/* =========================================================
   CONTROL DE PRÉSTAMOS — versión en la nube (Firebase)
   Administrador + cobradores, datos sincronizados en tiempo real.
   La capa de datos está en store.js (window.S).
   ========================================================= */
const PERIODOS = ['DIARIO','SEMANAL','QUINCENAL','MENSUAL'];
const COLS = ['clientes','prestamos','pagos','salidas','capital','ingresos','entregas','renovaciones','users'];

const defaultConfig = () => ({ negocio:'Kuota', capitalInicial:0, fechaCapital:'',
  factores:{DIARIO:30,SEMANAL:4,QUINCENAL:2,MENSUAL:1}, tasaDefecto:20, excluirDomingos:false, redondeo:0,
  pais:'CO', conceptosGasto:['Gasolina','Alimentación','Transporte','Arreglo de moto','Celular y recargas','Papelería','Otros'],
  conceptosIngreso:['Multa','Seguro del cliente','Aporte a la ruta','Otros'], mensajeRecibo:'Gracias por su pago puntual.' });
const emptyDB = () => ({ config:defaultConfig(), clientes:[], prestamos:[], pagos:[], salidas:[], capital:[], ingresos:[], entregas:[], renovaciones:[], users:[],
  movruta:[], visitas:[], cierres:[], aperturas:[], aprobaciones:[], rutas:[], notas:[], caprutas:[], avisos:[] });

let DB = emptyDB();
let ME = null;            // perfil del usuario: {uid, nombre, email, rol, activo}
let view = 'panel';
let viewState = {};
let unsub = null;
const isAdmin = () => !!ME && (ME.rol==='ceo' || ME.rol==='admin');  // CEO y Admin ven todo el negocio
const isCeo = () => !!ME && ME.rol==='ceo';                            // solo el CEO edita, borra y configura
const rolDe = u => !u ? '' : u.rol==='ceo' ? 'CEO' : u.rol==='admin' ? 'Admin' : 'Ruta';
const horaDe = t => t ? new Date(t).toLocaleString('es-CO',{day:'2-digit',month:'short',hour:'numeric',minute:'2-digit'}) : '';
const isNative = () => !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());

function migrateConfig(c){
  const base = defaultConfig();
  const out = Object.assign(base, sanearDoc(c||{}));
  for(const k of ['tasaDefecto','redondeo']) out[k]=Number(out[k])||0;
  out.excluirDomingos=!!out.excluirDomingos;
  out.factores = Object.assign(defaultConfig().factores, (c||{}).factores||{});
  for(const k of Object.keys(out.factores)) out.factores[k]=Math.min(31,Math.max(1,Number(out.factores[k])||1));
  if(!MONEDAS[out.pais]) out.pais='CO';
  out.modoInteres = out.modoInteres==='mensual' ? 'mensual' : 'total';
  const lista = (v, def) => Array.isArray(v) ? v.filter(x=>typeof x==='string' && x.trim()).map(x=>x.trim().slice(0,40)).slice(0,40) : def;
  out.conceptosGasto = lista(out.conceptosGasto, defaultConfig().conceptosGasto);
  out.conceptosIngreso = lista(out.conceptosIngreso, defaultConfig().conceptosIngreso);
  out.mensajeRecibo = String(out.mensajeRecibo||'').slice(0,300);
  // qué hace lo que el cliente paga de más ('adelanta' = como el cuaderno). Antes se guardaba como 'excedente'
  out.cobradoresPrestan = out.cobradoresPrestan===true;
  out.pagoExtra = (out.pagoExtra==='adelanta' || (c||{}).excedente==='adelanta') ? 'adelanta' : 'atrasadas'; delete out.excedente;
  if(out.plantillas && typeof out.plantillas==='object'){ const pl={}; for(const k of ['recordatorio','mora','pazysalvo']) if(typeof out.plantillas[k]==='string') pl[k]=out.plantillas[k].slice(0,500); out.plantillas=pl; } else delete out.plantillas;
  if(out.notif && typeof out.notif==='object'){ const n={}; for(const k of ['pagos','creditos','nopago','cierres']) n[k]=!!out.notif[k]; out.notif=n; } else delete out.notif;
  for(const k of ['telDueno','mailDueno']) out[k]=String(out[k]||'').slice(0,120);
  return out;
}

/* ---- respaldo en el celular: nada de lo que se registra se pierde si la nube lo rechaza por un bloqueo ----
   Cada registro nuevo queda copiado en este equipo hasta que la nube confirma que lo guardó. Si la suscripción
   se vence o Kuota bloquea la cuenta antes de que suba (p. ej. el cobrador estaba sin señal), la copia se queda
   aquí y se sube sola cuando la cuenta vuelve a estar activa. Lo que aun así no se pueda subir se muestra en una lista. */
const PEND_COLS = ['clientes','prestamos','pagos','movruta','visitas','renovaciones','entregas','salidas','ingresos','capital','aprobaciones'];
function pendClave(f){ return 'kuota_'+(f||'pend')+'_'+((ME&&ME.empresaId)||'')+'_'+((ME&&ME.uid)||''); }
function pendLeer(f){ try{ const l=JSON.parse(localStorage.getItem(pendClave(f))||'[]'); return Array.isArray(l)?l:[]; }catch(e){ return []; } }
function pendGuardar(l, f){ try{ if(l.length) localStorage.setItem(pendClave(f), JSON.stringify(l.slice(-400))); else localStorage.removeItem(pendClave(f)); }catch(e){} }
function pendCabe(col, data){ if(!PEND_COLS.includes(col)) return false; try{ return JSON.stringify(data).length < 30000; }catch(e){ return false; } }
function pendPoner(col, id, data){ if(!ME || !pendCabe(col, data)) return; const l=pendLeer().filter(x=>x.k!==id); l.push({k:id, col, id, data, t:Date.now()}); pendGuardar(l); }
function pendPonerUpd(col, id, data){ if(!ME || !pendCabe(col, data)) return; const l=pendLeer(), k='u:'+id, x=l.find(y=>y.k===k);
  if(x) Object.assign(x.data, data); else l.push({k, op:'upd', col, id, data:Object.assign({}, data), t:Date.now()}); pendGuardar(l); }
function pendQuitar(k){ const l=pendLeer(), n=l.filter(x=>x.k!==k); if(n.length!==l.length) pendGuardar(n); }
function pendCambiar(id, data){ const l=pendLeer(), x=l.find(y=>y.k===id); if(x){ Object.assign(x.data, data); pendGuardar(l); } }
function cuentaVigente(){ const e=estadoSuscripcion(EMPRESA).estado; return e==='activa' || e==='gracia'; }
// la nube rechazó un registro: si es porque la cuenta quedó bloqueada se guarda en el celular para subirlo después
function falloGuardar(col, k, guardarCopia){ return e=>{
  if(!(e && e.code==='permission-denied')){ pendQuitar(k); return falloNube(e); }
  if(!cuentaVigente()){ if(guardarCopia) guardarCopia(); return avisarPendientes(); }
  falloNube(e);
  // el aviso de bloqueo puede llegar unos segundos después del rechazo
  setTimeout(()=>{ if(!cuentaVigente()){ if(guardarCopia) guardarCopia(); avisarPendientes(); } else pendQuitar(k); }, 5000);
}; }
function nubeNuevo(col, id, obj){
  pendPoner(col, id, obj);
  S.set(col, id, obj).then(()=>pendQuitar(id), falloGuardar(col, id));
}
function avisarPendientes(){ if(datosActivos) scheduleRender(); }
function pendFallido(x){ const l=pendLeer('fallidos'); l.push(Object.assign({}, x, {falloEn:Date.now()})); pendGuardar(l, 'fallidos'); }
const esperarSubida = (p, ms) => Promise.race([p.then(()=>'ok'), new Promise(r=>setTimeout(()=>r('tarde'), ms))]);
let subiendoPend = false;
async function subirPendientes(manual){
  if(subiendoPend || !ME || !datosActivos || !cuentaVigente()) return;
  if(navigator.onLine===false){ if(manual) toast('Sin señal: se suben cuando vuelva el internet'); return; }
  const l = pendLeer(); if(!l.length){ if(manual) toast('No hay nada pendiente'); return; }
  subiendoPend = true; let subidos = 0, malos = 0;
  try{
    for(const x of l){
      if(!cuentaVigente()) break;
      if(!x.op && Date.now()-(x.t||0) < 60000) continue;           // recién hecho: lo está subiendo la app
      if(!x.op){ const hay = await S.enNube(x.col, x.id); if(hay===null) continue; if(hay){ pendQuitar(x.k); continue; } }
      try{
        const r = await esperarSubida(x.op==='upd' ? S.update(x.col, x.id, x.data) : S.set(x.col, x.id, x.data), 20000);
        if(r==='ok'){ pendQuitar(x.k); subidos++; }
      }catch(e){
        if(e && e.code==='permission-denied' && !cuentaVigente()) break;
        pendQuitar(x.k); pendFallido(x); malos++;
      }
    }
  } finally { subiendoPend = false; }
  if(subidos) toast(`Se subieron ${subidos} registro${subidos===1?'':'s'} que estaban guardados en este celular`);
  if(malos) toast(`${malos} registro${malos===1?'':'s'} no se pudo guardar. Revisa el aviso arriba`);
  if(subidos || malos) scheduleRender(); else if(manual) toast('Aún no se pudo subir. Se intenta solo más tarde');
}
function descPend(x){
  const d = x.data||{}, tipo = COLS_AUDIT[x.col] || x.col;
  if(x.op==='upd') return `Cambio en ${tipo} · ${describirDoc(x.col, Object.assign({}, (DB[x.col]||[]).find(y=>y.id===x.id)||{}, d))}`;
  if(x.col==='pagos'){ const p = DB.prestamos.find(y=>y.id===d.prestamoId)||{}; return `Pago de ${nombreCliente(p.clienteId)||'cliente'} · ${fmt(d.monto)} · ${fdate(d.fecha)}`; }
  if(x.col==='clientes') return `Cliente nuevo · ${d.nombre||''}`;
  if(x.col==='prestamos') return `Préstamo · ${nombreCliente(d.clienteId)} · ${fmt(d.monto)} · ${fdate(d.fecha)}`;
  if(x.col==='visitas') return `Visita · ${nombreCliente(d.clienteId)} · ${fdate(d.fecha)}`;
  return `${tipo[0].toUpperCase()+tipo.slice(1)} · ${describirDoc(x.col, d)}`;
}
function avisoPendientes(){
  const p = pendLeer().filter(x=>x.op || Date.now()-(x.t||0) > 120000), f = pendLeer('fallidos');
  if(!p.length && !f.length) return '';
  return `<div class="banner">${f.length?`<b>${f.length} registro${f.length===1?'':'s'} no se pudo guardar en la nube.</b> Vuelve a registrarlo${f.length===1?'':'s'} a mano. `:''}${p.length?`${p.length} registro${p.length===1?'':'s'} de este celular aún no ${p.length===1?'está':'están'} en la nube (sin señal o cuenta bloqueada); ${p.length===1?'está guardado':'están guardados'} aquí y se suben solos. `:''}<button class="btn sm" onclick="verPendientes()">Ver</button></div>`;
}
function verPendientes(){
  const p = pendLeer(), f = pendLeer('fallidos');
  const fila = (x, i, fall) => `<tr><td>${esc(descPend(x))}<div class="muted" style="font-size:12px">Hecho ${new Date(x.t||0).toLocaleString('es-CO',{day:'numeric',month:'short',hour:'numeric',minute:'2-digit'})}</div></td>${fall?`<td class="num"><button class="btn sm" onclick="quitarFallido(${i})">Ya lo registré</button></td>`:''}</tr>`;
  openModal(`<h2>Registros guardados en este celular</h2>
    ${f.length?`<h3 style="margin-top:6px">No se pudieron guardar (${f.length})</h3><p class="muted" style="font-size:13px">La nube no los aceptó (por ejemplo, el día ya se cerró o pasaron más de 3 días). Regístralos de nuevo y luego márcalos.</p><table><tbody>${f.map((x,i)=>fila(x,i,true)).join('')}</tbody></table>`:''}
    ${p.length?`<h3 style="margin-top:10px">Esperando subir (${p.length})</h3><p class="muted" style="font-size:13px">Se suben solos cuando haya señal y la cuenta esté activa. No borres la app ni sus datos.</p><table><tbody>${p.map((x,i)=>fila(x,i,false)).join('')}</tbody></table>`:''}
    ${!p.length && !f.length?'<div class="empty">Todo está guardado en la nube.</div>':''}
    <div class="row" style="margin-top:14px">${p.length?'<button class="btn pri" id="pendSubir">Subir ahora</button>':''}<button class="btn" onclick="closeModal()">Cerrar</button></div>`);
  const b=document.getElementById('pendSubir'); if(b) b.onclick=async ()=>{ b.disabled=true; await subirPendientes(true); closeModal(); render(); };
}
function quitarFallido(i){ const f=pendLeer('fallidos'); f.splice(i,1); pendGuardar(f,'fallidos'); closeModal(); render(); if(f.length) verPendientes(); }
window.addEventListener && window.addEventListener('online', ()=>setTimeout(()=>subirPendientes(), 3000));
setInterval(()=>{ try{ subirPendientes(); }catch(e){} }, 180000);

/* ---- escritura en la nube: se aplica local de inmediato y se sincroniza ---- */
function falloNube(e){ console.error(e); toast(e && e.code==='permission-denied' ? 'No tienes permiso para hacer eso' : 'No se pudo guardar en la nube'); }
function dbAdd(col, data){
  const id = S.newId(col);
  const obj = Object.assign({id, creado:Date.now(), creadoPor: ME?ME.uid:''}, data);
  DB[col].push(obj);
  nubeNuevo(col, id, obj);
  return id;
}
function dbUpd(col, id, data){
  const cur = DB[col].find(x=>x.id===id);
  if(['prestamos','pagos','clientes'].includes(col) && typeof auditar==='function' && !('orden' in data && Object.keys(data).length===1) && !('lat' in data) && !('castigado' in data))
    auditar('editar', COLS_AUDIT[col], id, describirDoc(col, cur) + ' → ' + Object.keys(data).filter(k=>cur && String(cur[k])!==String(data[k])).join(', '));
  if(cur) Object.assign(cur, data);
  pendCambiar(id, data);
  S.update(col, id, data).then(()=>pendQuitar('u:'+id), falloGuardar(col, 'u:'+id, ()=>pendPonerUpd(col, id, data)));
}
const COLS_AUDIT = {prestamos:'préstamo', pagos:'pago', clientes:'cliente', entregas:'entrega/base', movruta:'gasto de ruta', salidas:'egreso', ingresos:'ingreso', capital:'capital', cierres:'cierre de ruta', renovaciones:'renovación'};
function describirDoc(col, x){
  if(!x) return '';
  if(col==='pagos'||col==='prestamos'){ const p = col==='pagos' ? DB.prestamos.find(y=>y.id===x.prestamoId)||{} : x; return `${nombreCliente(p.clienteId)} · ${fmt(x.monto)} · ${fdate(x.fecha)}`; }
  if(col==='clientes') return x.nombre||'';
  return [x.concepto, x.valor!=null?fmt(x.valor):'', x.fecha?fdate(x.fecha):''].filter(Boolean).join(' · ');
}
function dbDel(col, id){
  if(COLS_AUDIT[col] && typeof auditar==='function') auditar(col==='cierres'?'reabrir':'borrar', COLS_AUDIT[col], id, describirDoc(col, (DB[col]||[]).find(x=>x.id===id)));
  DB[col] = DB[col].filter(x=>x.id!==id); pendQuitar(id); pendQuitar('u:'+id);
  S.remove(col, id).catch(falloNube);
}
const CAMPOS_FINANZAS = ['capitalInicial','fechaCapital'];   // solo el CEO los puede leer
/* nombre y logo de cada empresa (salen en los recibos) */
let LOGO = '', LOGO_IMG = null;
const LOGO_OK = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/;
function nombreNegocio(){ const n=(DB.config.negocio||'').trim(); return (n && n!=='Kuota') ? n : ((typeof EMPRESA!=='undefined' && EMPRESA && EMPRESA.nombre) || n || 'Kuota'); }
function ponerLogo(l){
  LOGO = (typeof l==='string' && l.length<400000 && LOGO_OK.test(l)) ? l : '';
  LOGO_IMG = null; if(LOGO){ const i=new Image(); i.onload=()=>{ LOGO_IMG=i; }; i.src=LOGO; }
}
function achicarLogo(file){
  return new Promise((res, rej)=>{
    const url=URL.createObjectURL(file), img=new Image();
    img.onload=()=>{ URL.revokeObjectURL(url);
      let lado=420, out='';
      for(let i=0;i<8;i++){
        const k=Math.min(1, lado/Math.max(img.width,img.height)), cv=document.createElement('canvas');
        cv.width=Math.max(1,Math.round(img.width*k)); cv.height=Math.max(1,Math.round(img.height*k));
        cv.getContext('2d').drawImage(img,0,0,cv.width,cv.height);
        out=cv.toDataURL('image/png');                          // png: respeta el fondo transparente
        if(out.length>300000){ const c2=document.createElement('canvas'); c2.width=cv.width; c2.height=cv.height; const g=c2.getContext('2d'); g.fillStyle='#fff'; g.fillRect(0,0,c2.width,c2.height); g.drawImage(cv,0,0); out=c2.toDataURL('image/jpeg',0.85); }
        if(out.length<300000) break; lado=Math.round(lado*0.75);
      }
      out.length<380000 ? res(out) : rej(new Error('grande'));
    };
    img.onerror=()=>{ URL.revokeObjectURL(url); rej(new Error('imagen')); };
    img.src=url;
  });
}
async function subirLogo(input){
  const f=input.files&&input.files[0]; input.value=''; if(!f) return;
  try{ const l=await achicarLogo(f); await S.setMarca({logo:l, actualizado:Date.now()}); ponerLogo(l); render(); toast('Logo guardado'); }
  catch(e){ console.error(e); toast(String(e&&e.code)==='permission-denied'?'Falta publicar las reglas nuevas de Firebase':'No se pudo guardar el logo (prueba con otra imagen)'); }
}
async function quitarLogo(){
  if(!await confirmar('¿Quitar el logo del negocio?')) return;
  S.setMarca({logo:'', actualizado:Date.now()}).then(()=>{ ponerLogo(''); render(); toast('Logo quitado'); }).catch(falloNube);
}
function bloqueLogo(){
  return `<div class="f full"><span>Logo del negocio (sale en los recibos)</span>
    <div class="row" style="align-items:center;gap:12px">
      <div style="width:84px;height:84px;border-radius:12px;background:#fff;display:flex;align-items:center;justify-content:center;overflow:hidden">${LOGO?`<img src="${LOGO}" alt="Logo" style="max-width:100%;max-height:100%;object-fit:contain">`:'<span style="color:#999;font-size:12px">Sin logo</span>'}</div>
      <label class="btn sm pri">${LOGO?'Cambiar logo':'Subir logo'}<input type="file" accept="image/png,image/jpeg,image/webp" hidden onchange="subirLogo(this)"></label>
      ${LOGO?'<button type="button" class="btn sm" onclick="quitarLogo()">Quitar</button>':''}
    </div></div>`;
}
function cfgSave(){
  const general = {...DB.config}, fin = {};
  for(const k of CAMPOS_FINANZAS){ fin[k]=general[k]; delete general[k]; }
  S.setConfig(general).catch(falloNube);
  if(isCeo()) S.setFinanzas(fin).catch(falloNube);
}
function save(){ /* compatibilidad: la nube guarda en cada operación */ }

/* ---- render diferido si el usuario está escribiendo ---- */
let pendingRender=false;
function scheduleRender(){
  const a=document.activeElement, m=document.getElementById('main');
  if(a && m && m.contains(a) && /INPUT|TEXTAREA|SELECT/.test(a.tagName)){
    if(!pendingRender){ pendingRender=true; a.addEventListener('blur',()=>{ pendingRender=false; render(); },{once:true}); }
    return;
  }
  render();
}

/* ---------- utilidades ---------- */
/* moneda del negocio (Colombia, Perú, etc.) */
/* MONEDAS está en plan.js (lo usan la app y el portal) */
const MON = () => MONEDAS[(DB && DB.config && DB.config.pais) || 'CO'] || MONEDAS.CO;
// el símbolo de la moneda se puede ocultar (en Perú viene oculto: todos saben que son soles)
const verSimbolo = () => { const v = DB && DB.config && DB.config.verSimbolo; return typeof v==='boolean' ? v : ((DB && DB.config && DB.config.pais)!=='PE'); };
const fmt = n => { const m=MON(), t=(Number(n)||0).toLocaleString(m.loc,{minimumFractionDigits:m.dec, maximumFractionDigits:m.dec}); return verSimbolo() ? m.simbolo + ' ' + t : t; };
const fmtIn = n => (Number(n)||0).toLocaleString(MON().loc,{maximumFractionDigits:MON().dec});
const fmtN = n => (Number(n)||0).toLocaleString('es-CO',{maximumFractionDigits:2});
const esc = s => String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const todayStr = () => { const d=new Date(); return ymd(d); };
const ymd = d => d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
const parseD = s => { const [y,m,d]=s.split('-').map(Number); return new Date(y,m-1,d); };
const fdate = s => { if(!s) return ''; const d=parseD(s); return d.toLocaleDateString('es-CO',{day:'2-digit',month:'short',year:'numeric'}); };
const fdateShort = s => { const d=parseD(s); return d.toLocaleDateString('es-CO',{day:'2-digit',month:'short'}); };
const num = v => { if(typeof v==='number') return v;
  const dsep = (1.5).toLocaleString(MON().loc).charAt(1);           // separador decimal del país
  let s = String(v||'').replace(/[^\d,.-]/g,'');
  s = dsep===',' ? s.replace(/\./g,'').replace(',','.') : s.replace(/,/g,'');
  if(!MON().dec && dsep!==',') s = s.replace(/\.(?=\d{3}(\D|$))/g,'');
  return Number(s)||0; };
const clienteById = id => DB.clientes.find(c=>c.id===id);
const nombreCliente = id => (clienteById(id)||{}).nombre || '(cliente borrado)';
const userById = id => DB.users.find(u=>u.id===id);
const nombreUsuario = id => !id ? 'Sin asignar' : (ME && ME.uid===id ? (ME.nombre||'Yo') : ((userById(id)||{}).nombre || 'Usuario'));
const cobradores = () => DB.users.filter(u=>u.rol==='cobrador').sort((a,b)=>(a.ruta||a.nombre||'').localeCompare(b.ruta||b.nombre||''));
/* cada cobrador es una RUTA: tiene nombre de ruta, sus clientes, su base y su cuadre */
const rutaDe = u => !u ? 'Sin ruta' : (u.ruta ? u.ruta : 'Ruta de '+(u.nombre||''));
const nombreRuta = id => { if(!id) return 'Sin ruta'; const u = (ME && ME.uid===id) ? Object.assign({}, userById(id)||{}, ME) : userById(id); return u ? (u.rol==='cobrador' ? rutaDe(u) : (u.nombre||'')) : 'Ruta'; };
const rutaCompleta = u => u.ruta ? `${u.ruta} · ${u.nombre||''}` : rutaDe(u);

function toast(msg){
  const t=document.createElement('div'); t.className='toast'; t.textContent=msg;
  document.body.appendChild(t); setTimeout(()=>t.remove(),2300);
}

/* ---------- cálculos (misma lógica del Excel) ---------- */
// Interés mensual = valor * %; Total = valor + interés mensual * meses
// No. cuotas = meses * factor (DIARIO 30, SEMANAL 4, QUINCENAL 2, MENSUAL 1)
// Valor cuota = Total / cuotas ; capital x cuota = valor/cuotas ; interés x cuota = interés total / cuotas
function calcular(monto, tasa, meses, periodo){
  const f = DB.config.factores[periodo] || 1;
  const cuotas = Math.max(1, Math.round(meses * f));
  const interesMes = monto * tasa/100;
  const interesTotal = interesMes * meses;
  const total = monto + interesTotal;
  let valorCuota = total / cuotas;
  const r = Number(DB.config.redondeo)||0;
  if(r>0) valorCuota = Math.ceil(valorCuota / r) * r;
  return { cuotas, interesMes, interesTotal, total, valorCuota,
           capitalCuota: monto/cuotas, interesCuota: interesTotal/cuotas };
}
/* crédito por número de cuotas: el dueño escoge cuántas (25 días, 10 semanas…) y cómo se cobra el interés
   modo 'total'   → el % se cobra una sola vez sobre el préstamo (ej. 20% sin importar las cuotas)
   modo 'mensual' → el % es mensual y crece con la duración (cuotas ÷ cuotas por mes) */
const UNIDAD_CUOTA = {DIARIO:['día','días'], SEMANAL:['semana','semanas'], QUINCENAL:['quincena','quincenas'], MENSUAL:['mes','meses']};
function calcularCuotas(monto, tasa, cuotas, periodo, modo){
  const f = DB.config.factores[periodo] || 1;
  cuotas = Math.max(1, Math.round(Number(cuotas)||1));
  const meses = cuotas / f;
  const interesTotal = modo==='mensual' ? monto*tasa/100*meses : monto*tasa/100;
  const total = monto + interesTotal;
  let valorCuota = total / cuotas;
  const r = Number(DB.config.redondeo)||0;
  if(r>0) valorCuota = Math.ceil(valorCuota / r) * r;
  return { cuotas, meses: Math.round(meses*10000)/10000, interesMes: meses>0 ? interesTotal/meses : interesTotal, interesTotal, total, valorCuota,
           capitalCuota: monto/cuotas, interesCuota: interesTotal/cuotas };
}
const modoDe = p => p.modoInteres || (p.id ? 'mensual' : (DB.config.modoInteres||'total'));
function addPeriodo(d, periodo, excluirDomingos){
  const n = new Date(d);
  if(periodo==='DIARIO'){
    n.setDate(n.getDate()+1);
    const fest = (DB.config && DB.config.festivos) || [];
    for(let i=0;i<10;i++){ if((excluirDomingos && n.getDay()===0) || fest.includes(ymd(n))) n.setDate(n.getDate()+1); else break; }
  }
  else if(periodo==='SEMANAL') n.setDate(n.getDate()+7);
  else if(periodo==='QUINCENAL') n.setDate(n.getDate()+15);
  else { const day=n.getDate(); n.setMonth(n.getMonth()+1); if(n.getDate()!==day) n.setDate(0); }
  return n;
}
/* días dados (dominical / fuerza mayor): la cuota de ese día pasa al día siguiente y no cuenta como mora */
let _libIdx=null, _libRef=null, _libLen=-1;
function diasLibres(prestamoId, cobradorId){
  const V = (typeof DB!=='undefined' && DB.visitas) || [];
  if(_libRef!==V || _libLen!==V.length){ _libIdx={}; for(const v of V) if(v.resultado==='dominical') (_libIdx[v.prestamoId]=_libIdx[v.prestamoId]||new Set()).add(v.fecha); _libRef=V; _libLen=V.length; }
  const propios = (prestamoId && _libIdx[prestamoId]) || null;
  // opción del negocio: los días que la ruta no abrió no cuentan (las cuotas se corren y no generan mora)
  const sin = (cobradorId && DB.config && DB.config.sinAbrir==='correr' && typeof diasSinAbrirCache==='function') ? diasSinAbrirCache(cobradorId) : null;
  if(!sin || !sin.size) return propios;
  if(!propios) return sin;
  return new Set([...propios, ...sin]);
}
function diaSiguienteHabil(d, excluirDomingos, libres){
  const n=new Date(d);
  for(let i=0;i<60;i++){ n.setDate(n.getDate()+1); if((excluirDomingos && n.getDay()===0) || (libres && libres.has(ymd(n)))) continue; break; }
  return n;
}
// días de la semana (1=lunes … 6=sábado) que a este crédito no se le cobran, ej. su pico y placa
const noCobroDe = p => new Set((Array.isArray(p.diasNoCobro) ? p.diasNoCobro : []).map(Number).filter(d=>d>=1 && d<=6).slice(0,3));
function cronograma(p){
  const out=[]; let d=parseD(p.fecha);
  const dl = diasLibres(p.id, p.cobradorId), nc = noCobroDe(p);
  const libres = nc.size ? { has: f => (dl && dl.has(f)) || nc.has(parseD(f).getDay()) } : dl;
  for(let i=1;i<=p.cuotas;i++){
    // primeraCuota: en renovaciones se puede dejar que siga cobrando el mismo día de siempre (ej. los jueves)
    if(i===1 && p.primeraCuota && p.primeraCuota>p.fecha) d=parseD(p.primeraCuota); else d=addPeriodo(d,p.periodo,p.excluirDomingos);
    if(libres && libres.has(ymd(d))){
      // diario: se corre todo el calendario un día; semanal/quincenal/mensual: solo esa cuota pasa al día siguiente
      if(p.periodo==='DIARIO'){ for(let g=0; g<30 && libres.has(ymd(d)); g++) d=addPeriodo(d,p.periodo,p.excluirDomingos); out.push({n:i,fecha:ymd(d)}); }
      else out.push({n:i,fecha:ymd(diaSiguienteHabil(d,p.excluirDomingos,libres)), corrida:ymd(d)});
    } else out.push({n:i,fecha:ymd(d)});
  }
  return out;
}
/* siguiente fecha de cobro del crédito viejo, siguiendo su mismo día (después de hoy) */
function siguienteMismoDia(pViejo, periodo, hoy=todayStr()){
  const cron = cronograma(pViejo);
  let d = cron.length ? parseD(cron[cron.length-1].fecha) : parseD(pViejo.fecha);
  const fut = cron.find(c=>c.fecha>hoy);
  if(fut && periodo===pViejo.periodo) return fut.fecha;
  // si ya se le acabaron las cuotas (o cambió la forma de pago) se sigue contando desde su último día de cobro
  if(!fut) for(let i=0;i<400 && ymd(d)<=hoy;i++) d=addPeriodo(d,periodo,pViejo.excluirDomingos);
  else { d=parseD(fut.fecha); }
  return ymd(d);
}
const DIAS_SEM=['domingo','lunes','martes','miércoles','jueves','viernes','sábado'];
const diaSem = f => DIAS_SEM[parseD(f).getDay()];
/* ---------- semanales con día fijo de pago (ej. todos los sábados) ---------- */
const diasEntre = (a,b) => Math.round((parseD(b)-parseD(a))/864e5);
// fecha de la primera cuota tal como está hoy (sin días dados)
const primeraDe = p => p.primeraCuota && p.primeraCuota>p.fecha ? p.primeraCuota : ymd(addPeriodo(parseD(p.fecha), p.periodo, p.excluirDomingos));
// las dos próximas fechas con ese día de la semana, después de la fecha del préstamo
function opcionesPrimeraSemanal(fecha, dow){
  const d=parseD(fecha), out=[];
  for(let i=1;i<=14 && out.length<2;i++){ const x=new Date(d); x.setDate(d.getDate()+i); if(x.getDay()===dow) out.push(ymd(x)); }
  return out;
}
// por defecto, la que quede más cerca a una semana después del préstamo
function primeraSemanalDefecto(fecha, dow){
  const o=opcionesPrimeraSemanal(fecha, dow);
  return o.reduce((m,x)=>Math.abs(diasEntre(fecha,x)-7) < Math.abs(diasEntre(fecha,m)-7) ? x : m, o[0]);
}
const ORDEN_DIAS = [1,2,3,4,5,6,0];
const opcionesDiaSemana = sel => ORDEN_DIAS.map(d=>`<option value="${d}" ${d===sel?'selected':''}>${DIAS_SEM[d].charAt(0).toUpperCase()+DIAS_SEM[d].slice(1)}</option>`).join('');
const losDias = dow => 'los ' + DIAS_SEM[dow] + (dow===0||dow===6 ? 's' : '');   // los sábados, los lunes
/* selector de día fijo para semanales (renovaciones y aprobaciones) */
function htmlDiaSemanal(pfx){
  return `<div class="row" style="gap:12px;align-items:flex-end;flex-wrap:wrap">
    <label class="f" style="flex:1;min-width:150px">Día de pago<select class="input" id="${pfx}Dia"></select></label>
    <label class="f" style="flex:1;min-width:190px">Primera cuota<select class="input" id="${pfx}Pri"></select></label></div>`;
}
// fecha = día en que nace el crédito; inicial = primera cuota ya escogida (si la hay). Devuelve una función que da la fecha elegida.
function activarDiaSemanal(pfx, fecha, inicial, alCambiar){
  const dia=document.getElementById(pfx+'Dia'), pri=document.getElementById(pfx+'Pri');
  const ini = inicial && inicial>fecha ? inicial : '';
  dia.innerHTML = opcionesDiaSemana(parseD(ini || ymd(addPeriodo(parseD(fecha),'SEMANAL'))).getDay());
  const pinta = ()=>{
    const dow=Number(dia.value), ant=pri.value;
    let ops=opcionesPrimeraSemanal(fecha, dow);
    if(ini && parseD(ini).getDay()===dow && !ops.includes(ini)) ops=[ini, ...ops];
    const def = ops.includes(ant) ? ant : (ini && ops.includes(ini) ? ini : primeraSemanalDefecto(fecha, dow));
    pri.innerHTML = ops.map(x=>{ const n=diasEntre(fecha,x); return `<option value="${x}" ${x===def?'selected':''}>${fdate(x)} · ${n===1?'mañana':'en '+n+' días'}</option>`; }).join('');
  };
  dia.addEventListener('change',()=>{ pinta(); if(alCambiar) alCambiar(); });
  pri.addEventListener('change',()=>{ if(alCambiar) alCambiar(); });
  pinta();
  return ()=>pri.value;
}
const textoDiaPago = p => p.periodo==='SEMANAL' ? ` · ${losDias(parseD(primeraDe(p)).getDay())}` : '';
/* multa por no pago: cada N visitas "no pagó" se suma una cuota (o un valor fijo) al saldo */
/* multa por día de atraso: cada día que el cliente amanece atrasado se cobra un valor fijo según el monto del crédito
   (ej. créditos de más de 500.000 → 20.000 por día; de 500.000 o menos → 10.000 por día) */
const _multaDia = new Map();
function multaPorDia(p, m){
  const hoy = todayStr(), todos = pagosDe(p.id);
  // lo pagado en el sistema anterior (importado) ya estaba pagado antes: cuenta desde el principio
  const pagos = todos.filter(x=>x.tipo!=='importado' || x.ordenado), previo = todos.filter(x=>x.tipo==='importado' && !x.ordenado).reduce((s,x)=>s+x.monto,0);
  const key = [hoy, todos.length, todos.reduce((s,x)=>s+x.monto,0), p.fecha, p.cuotas, p.valorCuota, p.primeraCuota||'', (p.diasNoCobro||[]).join('.'), m.desde||'', m.umbral, m.alto, m.bajo, (DB.config.festivos||[]).length, (DB.visitas||[]).length, (DB.aperturas||[]).length, DB.config.sinAbrir||''].join('|');
  const c = _multaDia.get(p.id); if(c && c.key===key) return c.val;
  const unidad = (Number(p.monto)||0) > (Number(m.umbral)||500000) ? (Number(m.alto)||0) : (Number(m.bajo)||0);
  const cron = cronograma(p), vc = Number(p.valorCuota)||0, base = vc*(Number(p.cuotas)||0);
  const fest = new Set((DB.config && DB.config.festivos) || []), libres = diasLibres(p.id, p.cobradorId) || new Set();
  let dias = 0;
  if(unidad>0 && cron.length && vc>0){
    const d = parseD(cron[0].fecha); d.setDate(d.getDate()+1);
    let ic = 0, ip = 0, pagado = previo;
    for(let k=0; k<2000; k++){
      const f = ymd(d); if(f >= hoy) break;
      while(ic < cron.length && cron[ic].fecha < f) ic++;            // cuotas vencidas antes de este día
      while(ip < pagos.length && pagos[ip].fecha <= f){ pagado += pagos[ip].monto; ip++; }
      const esperado = Math.min(base, ic*vc);
      const cuenta = (!m.desde || f >= m.desde) && !(p.excluirDomingos && d.getDay()===0) && !fest.has(f) && !libres.has(f) && !noCobroDe(p).has(d.getDay());
      if(cuenta && esperado - pagado > 1) dias++;
      if(pagado >= base - 0.5) break;
      d.setDate(d.getDate()+1);
    }
  }
  const val = {valor: dias*unidad, n: dias, veces: dias, porDia: unidad, tipo:'dia'};
  _multaDia.set(p.id, {key, val}); return val;
}
function multaDe(p){
  const m = (DB.config && DB.config.multa) || {};
  if(m.activa && m.tipo==='dia') return multaPorDia(p, m);
  if(!m.activa || !(Number(m.cada)>0)) return {valor:0, n:0, veces:0};
  const n = DB.visitas.filter(v=>v.prestamoId===p.id && v.resultado!=='dominical' && (!m.desde || v.fecha>=m.desde)).length;
  const veces = Math.floor(n / Number(m.cada));
  const unidad = m.tipo==='fijo' ? (Number(m.valor)||0) : (Number(p.valorCuota)||0);
  return {valor: veces*unidad, n, veces};
}
/* reparto de los pagos en las cuotas, como en el cuaderno: el pago de un día cubre primero la cuota de ese
   mismo día, luego las cuotas atrasadas (las más viejas primero) y lo que sobre adelanta las siguientes.
   Con el ajuste "adelanta" (como en el cuaderno): si paga de más en su día de cuota, lo de más adelanta las siguientes;
   si paga un día que no es de cuota, cubre la cuota que venía debiendo más reciente y luego las anteriores.
   Los pagos importados sin fecha real (de otro sistema) se reparten en orden desde la primera cuota. */
function asignarPagos(p, e){
  const vc = Number(p.valorCuota)||0, cron = e.cron, n = cron.length, adelanta = DB.config && DB.config.pagoExtra==='adelanta';
  const res = cron.map(()=>({pag:0, fecha:''}));
  if(!vc) return res;
  const orden = e.pagos.slice().sort((a,b)=>{ const sa=(a.tipo==='importado'&&!a.ordenado)?0:1, sb=(b.tipo==='importado'&&!b.ordenado)?0:1;
    return sa-sb || a.fecha.localeCompare(b.fecha) || (a.creado||0)-(b.creado||0); });
  const poner = (k, m, f) => { const a = Math.min(m, vc - res[k].pag); if(a<=0.0001) return m; res[k].pag += a; if(vc - res[k].pag < 0.5) res[k].fecha = f; return m - a; };
  for(const x of orden){
    let m = x.monto; const f = (x.tipo==='importado' && !x.ordenado) ? '' : x.fecha;
    if(f){
      const diaDeCuota = cron.some(q=>q.fecha===f);
      for(let k=0;k<n && m>0.5;k++) if(cron[k].fecha===f) m = poner(k, m, f);   // la cuota de ese mismo día
      if(adelanta){
        if(diaDeCuota){ for(let k=0;k<n && m>0.5;k++){ if(cron[k].fecha>f) m = poner(k, m, f); } }   // pagó de más en su día: adelanta las siguientes
        else { for(let k=n-1;k>=0 && m>0.5;k--){ if(cron[k].fecha<f) m = poner(k, m, f); } }         // pagó otro día: es la cuota que venía debiendo (la más reciente primero)
      }
      for(let k=0;k<n && m>0.5;k++) if(cron[k].fecha<f) m = poner(k, m, f);     // las atrasadas
    }
    for(let k=0;k<n && m>0.5;k++) m = poner(k, m, f);                            // adelanta las siguientes
  }
  return res;
}
function pagosDe(id){ return DB.pagos.filter(x=>x.prestamoId===id).sort((a,b)=>a.fecha.localeCompare(b.fecha)); }
function estadoPrestamo(p, hoy=todayStr()){
  const pagos = pagosDe(p.id);
  const pagado = pagos.reduce((s,x)=>s+x.monto,0);
  const base = p.valorCuota * p.cuotas;
  const multa = multaDe(p);
  const totalReal = base + multa.valor; // lo que realmente se cobra (cuotas + multas por no pago)
  const saldo = Math.max(0, totalReal - pagado);              // lo que el cliente debe en total (cuotas + multas)
  // los pagos abonan primero a las cuotas; lo que pase de las cuotas abona a las multas
  const multaCobrada = Math.max(0, Math.min(pagado, totalReal) - base);
  const multaPend = Math.max(0, multa.valor - multaCobrada);   // multas generadas que aún no se han cobrado (no son plata real)
  const saldoCuotas = Math.max(0, base - pagado);              // deuda real del crédito, sin multas
  const cron = cronograma(p);
  const vencidas = cron.filter(c=>c.fecha<=hoy).length;
  const esperado = Math.min(totalReal, vencidas * p.valorCuota);
  let atraso = Math.max(0, esperado - pagado); if(atraso<1) atraso=0;          // pendiente hasta hoy (incluye la cuota de hoy)
  const vencidasAntes = cron.filter(c=>c.fecha<hoy).length;
  let atrasoMora = Math.max(0, Math.min(totalReal, vencidasAntes*p.valorCuota) - pagado); if(atrasoMora<1) atrasoMora=0; // solo cuotas de días anteriores
  // lo pendiente y la mora salen del mismo reparto día por día que muestra la tabla de cuotas (así nunca se contradicen)
  if(pagos.length && p.valorCuota>0){
    const asig = asignarPagos(p, {cron, pagos}); let a=0, am=0;
    cron.forEach((c,k)=>{ const falta = Math.max(0, p.valorCuota - asig[k].pag); if(c.fecha<=hoy) a+=falta; if(c.fecha<hoy) am+=falta; });
    atraso = a<1 ? 0 : Math.min(a, totalReal); atrasoMora = am<1 ? 0 : Math.min(am, totalReal);
  }
  const cuotasAtraso = atrasoMora>0 ? Math.ceil(atrasoMora / p.valorCuota - 1e-6) : 0;
  const cuotasPagadas = Math.min(p.cuotas, Math.floor((pagado+1) / p.valorCuota));
  const proxima = cron.find(c=>c.n>cuotasPagadas);
  const fracInteres = base>0 ? (base - p.monto)/base : 0;
  const pagadoImp = pagos.filter(x=>x.tipo==='importado').reduce((s,x)=>s+x.monto,0);
  const utilidad = Math.min(pagado, base) * fracInteres + Math.max(0, Math.min(pagado, totalReal) - base);
  const venceHoy = cron.some(c=>c.fecha===hoy);
  let estado = 'Al día';
  if(saldo<1) estado='Pagado';
  else if(p.castigado) estado='Castigado';
  else if(atrasoMora>0) estado='En mora';
  /* días de mora: en los diarios son los días de cobro que no pagó (como en el cuaderno: 1 fecha sin pagar = 1 día);
     en semanal, quincenal y mensual se cuentan las cuotas sin pagar y los días de calendario desde la primera */
  let diasMora = 0, diasCalendario = 0, cuotasSinPagar = 0;
  if(estado==='En mora'){
    const asig = asignarPagos(p, {cron, pagos}), pend = cron.filter((c,i)=>c.fecha<hoy && asig[i].pag < p.valorCuota - 0.5);
    const desde = pend[0] || proxima;
    if(desde) diasCalendario = Math.max(0, Math.round((parseD(hoy)-parseD(desde.fecha))/864e5));
    cuotasSinPagar = Math.max(1, pend.length);
    diasMora = p.periodo==='DIARIO' ? cuotasSinPagar : diasCalendario;
  }
  if(p.castigado){ atraso=0; atrasoMora=0; }
  return { periodo: p.periodo, diasCalendario, cuotasSinPagar, pagado, pagadoImp, multa, multaPend, multaCobrada, saldoCuotas, saldo, totalReal, atraso, atrasoMora, cuotasAtraso, cuotasPagadas, proxima, utilidad, estado, venceHoy, cron, pagos, diasMora,
           ultimoPago: pagos.length? pagos[pagos.length-1].fecha : null };
}
function resumen(){
  const hoy = todayStr();
  let capCalle=0, prestado=0, recaudo=0, utilidad=0, cartera=0, mora=0, activos=0, enMora=0, multasPend=0, multasCobradas=0, conMulta=0;
  for(const p of DB.prestamos){
    const e = estadoPrestamo(p,hoy);
    if(!p.importado) prestado += p.monto;
    recaudo += e.pagado - e.pagadoImp; utilidad += e.utilidad * (e.pagado ? (e.pagado - e.pagadoImp)/e.pagado : 0);
    multasCobradas += e.multaCobrada;
    if(e.estado!=='Pagado' && e.estado!=='Castigado'){
      const base=(Number(p.valorCuota)||0)*(Number(p.cuotas)||0);
      capCalle += Math.max(0, p.monto - (base>0 ? Math.min(p.monto, Math.min(e.pagado, base)*p.monto/base) : 0));   // solo capital que falta volver
    }
    if(e.estado!=='Pagado' && e.estado!=='Castigado'){ cartera += e.saldoCuotas; activos++; if(e.multaPend>0.5){ multasPend += e.multaPend; conMulta++; } }
    if(e.estado==='En mora'){ mora += e.atrasoMora; enMora++; }
  }
  const salidas = DB.salidas.reduce((s,x)=>s+x.valor,0) + DB.movruta.filter(x=>x.tipo==='gasto').reduce((s,x)=>s+x.valor,0);
  const aportes = DB.capital.reduce((s,x)=>s+x.valor,0);
  const ingresos = DB.ingresos.reduce((s,x)=>s+x.valor,0) + DB.movruta.filter(x=>x.tipo==='ingreso').reduce((s,x)=>s+x.valor,0);
  const capital = DB.config.capitalInicial + aportes;
  const caja = capital - prestado + recaudo + ingresos - salidas;
  const recaudoHoy = DB.pagos.filter(x=>x.fecha===hoy && efectivo(x)).reduce((s,x)=>s+x.monto,0);
  const hace = n => ymd(new Date(parseD(hoy).getTime() - n*864e5));
  const ayer = hace(1), sem = hace(6), mes = hoy.slice(0,7);
  const recaudoAyer = DB.pagos.filter(x=>x.fecha===ayer && efectivo(x)).reduce((s,x)=>s+x.monto,0);
  const recaudo7 = DB.pagos.filter(x=>x.fecha>=sem && x.fecha<=hoy && efectivo(x)).reduce((s,x)=>s+x.monto,0);
  const gastosMes = DB.salidas.filter(x=>(x.fecha||'').startsWith(mes)).reduce((s,x)=>s+x.valor,0) + DB.movruta.filter(x=>x.tipo==='gasto' && (x.fecha||'').startsWith(mes)).reduce((s,x)=>s+x.valor,0);
  return { capCalle, recaudoAyer, recaudo7, gastosMes, prestado, recaudo, utilidad, cartera, mora, activos, enMora, salidas, caja, capital, multasPend, multasCobradas, conMulta,
           efectivoTotal: capital + utilidad + ingresos, utilidadNeta: utilidad + ingresos - salidas, recaudoHoy, ingresos };
}
/* contador aparte: multas generadas que no se han cobrado. No suman a caja, cartera ni utilidad */
function contadorMultas(r){
  const act = (DB.config.multa||{}).activa;
  return `<div class="card pad multas-box" style="margin-top:16px;display:flex;flex-wrap:wrap;gap:18px;align-items:center">
    <div style="flex:1;min-width:200px"><div class="l muted" style="font-size:12.5px">Multas por cobrar (aparte)</div><div style="font-size:24px;font-weight:700;color:var(--amber)">${fmt(r.multasPend)}</div>
      <div class="muted" style="font-size:12px">${act?`${r.conMulta} crédito(s) con multa pendiente. No se suma a la caja, la cartera ni la utilidad hasta que el cliente la pague.`:`Las multas están apagadas. ${isCeo()?'<a href="#" onclick="go(\'ajustes\');return false" style="color:var(--amber)">Actívalas en Ajustes</a>':'El dueño las activa en Ajustes'} → “Cobros: festivos, multas y seguro”.`}</div></div>
    <div style="min-width:160px"><div class="l muted" style="font-size:12.5px">Multas ya cobradas</div><div style="font-size:20px;font-weight:700;color:var(--green)">${fmt(r.multasCobradas)}</div><div class="muted" style="font-size:12px">Esta sí es plata real y ya está en la caja</div></div>
  </div>`;
}
function cobrosDelDia(hoy=todayStr()){
  const out=[];
  for(const p of DB.prestamos){
    const e = estadoPrestamo(p,hoy);
    if(e.estado==='Castigado') continue;
    const pagadoHoy = e.pagos.filter(x=>x.fecha===hoy && efectivo(x)).reduce((s,x)=>s+x.monto,0);
    if(e.estado==='Pagado' && pagadoHoy<0.5) continue;      // el que terminó de pagar hoy sigue en la lista del día (en visitados)
    if(e.atraso>0.5 || e.venceHoy || pagadoHoy>0 || (typeof diaDado==='function' && diaDado(p.id, hoy))){
      // cobrar = todo lo atrasado; hoyCobrar = solo la cuota de este día; mora = lo de días anteriores (aparte)
      out.push({p,e,pagadoHoy,cobrar: e.atraso, hoyCobrar: Math.max(0, e.atraso - e.atrasoMora), mora: e.atrasoMora});
    }
  }
  return out.sort((a,b)=>b.e.atraso-a.e.atraso);
}

/* ---------- navegación ---------- */
const ICONS = {
  panel:'<path d="M3 13h8V3H3zm0 8h8v-6H3zm10 0h8V11h-8zm0-18v6h8V3z"/>',
  cobros:'<path d="M12 2a10 10 0 100 20 10 10 0 000-20zm1 15h-2v-2h2zm0-4h-2V7h2z"/>',
  prestamos:'<path d="M21 7H3a1 1 0 00-1 1v8a1 1 0 001 1h18a1 1 0 001-1V8a1 1 0 00-1-1zm-9 8a3 3 0 110-6 3 3 0 010 6z"/>',
  clientes:'<path d="M16 11a4 4 0 10-4-4 4 4 0 004 4zm-8 0a3 3 0 10-3-3 3 3 0 003 3zm8 2c-2.7 0-8 1.3-8 4v3h16v-3c0-2.7-5.3-4-8-4zm-8 0c-.3 0-.7 0-1.1.1A4.7 4.7 0 019 17v3H1v-3c0-2.2 4.4-4 7-4z"/>',
  salidas:'<path d="M5 20h14v-2H5zm7-17l-7 7h4v6h6v-6h4z"/>',
  calculadora:'<path d="M7 2h10a2 2 0 012 2v16a2 2 0 01-2 2H7a2 2 0 01-2-2V4a2 2 0 012-2zm0 2v4h10V4zm1 7v2h2v-2zm4 0v2h2v-2zm4 0v6h2v-6zm-8 4v2h2v-2zm4 0v2h2v-2z"/>',
  movimientos:'<path d="M7 3L3 7l4 4V8h11V6H7zm10 10v3H6v2h11v3l4-4z"/>',
  ajustes:'<path d="M19.4 13a7.5 7.5 0 000-2l2.1-1.6-2-3.5-2.5 1a7.6 7.6 0 00-1.7-1L15 3h-4l-.4 2.7a7.6 7.6 0 00-1.7 1l-2.5-1-2 3.5L6.6 11a7.5 7.5 0 000 2l-2.1 1.6 2 3.5 2.5-1a7.6 7.6 0 001.7 1L11 21h4l.4-2.7a7.6 7.6 0 001.7-1l2.5 1 2-3.5zM13 15.5a3.5 3.5 0 110-7 3.5 3.5 0 010 7z"/>'
};
ICONS.cuadre='<path d="M3 6h18v12H3zm2 2v8h14V8zm7 1.5a2.5 2.5 0 110 5 2.5 2.5 0 010-5z"/>';
ICONS.suscripcion='<path d="M20 4H4a2 2 0 00-2 2v12a2 2 0 002 2h16a2 2 0 002-2V6a2 2 0 00-2-2zm0 14H4v-6h16zm0-10H4V6h16z"/>';
ICONS.usuarios='<path d="M12 12a4 4 0 100-8 4 4 0 000 8zm0 2c-3.3 0-8 1.7-8 5v1h16v-1c0-3.3-4.7-5-8-5zm7-6h2v2h2v2h-2v2h-2v-2h-2v-2h2z"/>';
const NAV_ADMIN = [['panel','Panel','Panel'],['cobros','Cobros del día','Cobros'],['movimientos','Movimientos','Caja'],['cuadre','Cuadre de caja','Cuadre'],['renovaciones','Renovaciones','Renovar'],['prestamos','Préstamos','Préstamos'],['clientes','Clientes','Clientes'],['salidas','Salidas de dinero','Gastos'],['usuarios','Usuarios','Usuarios'],['suscripcion','Mi suscripción','Plan'],['calculadora','Calculadora','Calcular'],['ajustes','Ajustes y respaldo','Ajustes']];
const NAV_COB = [['cobros','Mi ruta','Ruta'],['clientes','Mis clientes','Clientes'],['prestamos','Préstamos','Préstamos'],['cuadre','Mi cuadre','Cuadre']];
const PERMITIDAS_COB = ['cobros','clientes','prestamos','cuadre','calculadora','avisos'];
ICONS.renovaciones='<path d="M12 4V1L8 5l4 4V6a6 6 0 016 6 6 6 0 01-.7 2.8l1.5 1.5A8 8 0 0020 12a8 8 0 00-8-8zm0 14a6 6 0 01-6-6c0-1 .3-2 .7-2.8L5.2 7.7A8 8 0 004 12a8 8 0 008 8v3l4-4-4-4z"/>';
const SOLO_CEO = ['panel','movimientos','salidas','usuarios','ajustes','suscripcion','analisis','nomina','auditoria'];  // el Admin no ve el dinero del negocio
/* menú: pocas opciones principales y el resto en "Más" */
ICONS.caja=ICONS.movimientos;
ICONS.mas='<path d="M6 10a2 2 0 100 4 2 2 0 000-4zm6 0a2 2 0 100 4 2 2 0 000-4zm6 0a2 2 0 100 4 2 2 0 000-4z"/>';
const VISTAS_CAJA = ['movimientos','cuadre','salidas'];
function menu(){
  if(isCeo()) return { main:[['panel','Panel'],['cobros','Cobros'],['prestamos','Préstamos'],['clientes','Clientes'],['caja','Caja']],
                       mas:[['analisis','Análisis de rutas'],['mapa','Mapa'],['renovaciones','Aprobaciones'],['avisos','Avisos a clientes'],['usuarios','Usuarios'],['nomina','Liquidación'],['auditoria','Auditoría'],['suscripcion','Mi suscripción'],['calculadora','Calculadora'],['ajustes','Ajustes']] };
  if(isAdmin()) return { main:[['cobros','Cobros'],['prestamos','Préstamos'],['clientes','Clientes'],['cuadre','Cuadre']],
                         mas:[['mapa','Mapa'],['renovaciones','Aprobaciones'],['avisos','Avisos a clientes'],['calculadora','Calculadora']] };
  return { main:[['cobros','Mi ruta'],['clientes','Clientes'],['prestamos','Préstamos'],['cuadre','Cuadre'],['calculadora','Calcular']], mas:[] };
}
function renderNav(){
  const n = cobrosDelDia().filter(c=>c.cobrar>0.5 && !(typeof rutaVisitado==='function' && rutaVisitado(c, todayStr()))).length;
  const nRen = isAdmin() ? DB.renovaciones.filter(r=>r.estado==='pendiente').length + DB.aprobaciones.filter(a=>a.estado==='pendiente').length : 0;
  const pend = isCeo() ? DB.users.filter(u=>u.estado==='pendiente').length : 0;
  let M = menu();
  // en computador (navegador ancho) se muestra todo el menú a lo largo; en celular y en la APK queda el menú corto con "Más"
  if(!isNative() && !movil() && M.mas.length) M = { main: M.main.concat(M.mas), mas: [] };
  const activo = k => k===view || (k==='caja' && isCeo() && VISTAS_CAJA.includes(view));
  const badge = k => k==='cobros'&&n ? n : k==='renovaciones'&&nRen ? nRen : k==='mas'&&nRen ? nRen : 0;
  const item = ([k,t]) => `<button class="${activo(k)?'on':''}" ${k==='mas'?'onclick="abrirMas()"':`data-go="${k==='caja'?'movimientos':k}"`}><svg viewBox="0 0 24 24" fill="currentColor">${ICONS[k]}</svg><span class="nl">${t}</span><span class="ns">${t}</span>${badge(k)?`<span class="badge">${badge(k)}</span>`:''}</button>`;
  const enMas = M.mas.some(([k])=>k===view);
  document.getElementById('nav').innerHTML = M.main.map(item).join('') + (M.mas.length ? item(['mas','Más']).replace('class=""', enMas?'class="on"':'class=""') : '');
  document.getElementById('logoName').innerHTML = `<img src="logo_dark.png" class="brand-img" alt="Kuota"><small style="display:flex;align-items:center;gap:8px">${LOGO?`<img src="${LOGO}" alt="" style="width:28px;height:28px;object-fit:contain;border-radius:6px;background:#fff;padding:2px">`:''}${esc(nombreNegocio())}</small>`;
  const who = `<div class="who" style="margin-bottom:8px">${ava(ME.nombre)}<div style="min-width:0"><b style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(ME.nombre||ME.email)}</b><span>${rolDe(ME)}</span></div></div>`;
  document.getElementById('userBox').innerHTML = who + `<button class="campana-lat" onclick="abrirNotificaciones()">${ICON_CAMPANA}<span>Notificaciones</span>${sinLeer()?`<span class="badge">${sinLeer()}</span>`:''}</button>` + (chipGPS()?`<div style="margin-bottom:8px">${chipGPS()}</div>`:'') + `<button onclick="cerrarSesion()">Cerrar sesión</button>`;
  document.getElementById('topUser').innerHTML = `<img src="logo_dark.png" class="brand-img sm" alt="Kuota"><span class="spacer"></span>${chipGPS()}${btnCampana()}${ava(ME.nombre)}<button class="btn sm" onclick="cerrarSesion()">Salir</button>`;
  void pend;
}
function abrirMas(){
  const M = menu(), nRen = DB.renovaciones.filter(r=>r.estado==='pendiente').length + DB.aprobaciones.filter(a=>a.estado==='pendiente').length, pend = isCeo()?DB.users.filter(u=>u.estado==='pendiente').length:0;
  openModal(`<h3>Más opciones</h3><div class="mas-grid">${M.mas.map(([k,t])=>`<button class="mas-item" onclick="closeModal();go('${k}')"><svg viewBox="0 0 24 24" fill="currentColor">${ICONS[k]}</svg><span>${t}</span>${k==='renovaciones'&&nRen?`<span class="badge">${nRen}</span>`:''}${k==='usuarios'&&pend?`<span class="badge">${pend}</span>`:''}</button>`).join('')}</div>
  <div class="actions"><button class="btn" onclick="closeModal()">Cerrar</button></div>`);
}
function tabsCaja(){
  if(!isCeo() || !VISTAS_CAJA.includes(view)) return '';
  const t=[['movimientos','Movimientos'],['cuadre','Cuadre de rutas'],['salidas','Egresos']];
  return `<div class="tabs caja-tabs">${t.map(([k,l])=>`<button class="${view===k?'on':''}" onclick="go('${k}')">${l}</button>`).join('')}</div>`;
}
const movil = () => window.innerWidth < 760;
let _eraMovil = movil();
window.addEventListener('resize',()=>{ if(movil()!==_eraMovil){ _eraMovil=movil(); if(ME) render(); } });
function go(v, st={}){ view=v; viewState=st; render(); window.scrollTo(0,0); }
document.addEventListener('click', e=>{
  const g = e.target.closest('[data-go]'); if(g){ go(g.dataset.go); }
});
function render(){
  if(!ME) return;
  if(!isAdmin() && !PERMITIDAS_COB.includes(view)) view='cobros';
  if(!isCeo() && SOLO_CEO.includes(view)) view='cobros';
  renderNav();
  const m = document.getElementById('main');
  m.innerHTML = avisoSoporte() + avisoSuscripcion() + avisoPendientes() + avisoIntentos() + tabsCaja() + (VIEWS[view]||VIEWS.panel)();
  if(AFTER[view]) AFTER[view]();
}

/* ---------- vistas ---------- */
const VIEWS = {}, AFTER = {};

/* la caja sale negativa cuando nunca se registró el capital con que empezó el negocio: se escoge desde qué día
   arranca en 0 y se guarda un ajuste de capital el día anterior por lo que había en la caja hasta ese día.
   Todo lo de ese día en adelante (cobros, préstamos, gastos) sí queda sumado. Se ve en Movimientos y se puede borrar. */
// la caja con lo que se registró en la app ANTES de ese momento (según la hora en que se metió cada cosa)
function cajaAntesDe(ts){
  const antes = x => (Number(x.creado)||0) < ts, ids = new Set(DB.prestamos.map(p=>p.id));
  const capital = (Number(DB.config.capitalInicial)||0) + DB.capital.filter(antes).reduce((s,x)=>s+(Number(x.valor)||0),0);
  const prestado = DB.prestamos.filter(p=>!p.importado && antes(p)).reduce((s,p)=>s+p.monto,0);
  const cobrado = DB.pagos.filter(x=>ids.has(x.prestamoId) && x.tipo!=='importado' && antes(x)).reduce((s,x)=>s+x.monto,0);
  const ingresos = DB.ingresos.filter(antes).reduce((s,x)=>s+x.valor,0) + DB.movruta.filter(x=>x.tipo==='ingreso' && antes(x)).reduce((s,x)=>s+x.valor,0);
  const gastos = DB.salidas.filter(antes).reduce((s,x)=>s+x.valor,0) + DB.movruta.filter(x=>x.tipo==='gasto' && antes(x)).reduce((s,x)=>s+x.valor,0);
  return { caja: capital - prestado + cobrado + ingresos - gastos };
}
function cajaHasta(f){ return cajaAntesDe(parseD(f).getTime()).caja; }
function arrancarCajaEnCero(){
  if(!isCeo()) return;
  const hoy = todayStr();
  openModal(`<h3>Empezar la caja en 0</h3>
  <p class="muted" style="margin-top:-6px">La caja sale negativa porque no se registró con cuánta plata empezó el negocio. Escoge desde qué momento arranca en $ 0: lo que se haya metido en la app desde esa hora (cobros, préstamos y gastos) sí cuenta como plata real; lo de antes queda por fuera.</p>
  <div class="form"><label class="f full">La caja empieza en 0 desde<input type="datetime-local" class="input" id="c0Fec" value="${hoy}T12:00"></label></div>
  <div class="calcbox" id="c0Info" style="margin-top:12px"></div>
  <div class="actions"><button class="btn" onclick="closeModal()">Cancelar</button><button class="btn pri" id="c0Ok">Empezar en 0</button></div>`);
  const calc = () => { const v = document.getElementById('c0Fec').value || (hoy+'T12:00'), ts = new Date(v).getTime();
    const base = cajaAntesDe(ts).caja, ajuste = Math.round(-base), queda = resumen().caja + ajuste;
    const desde = x => (Number(x.creado)||0) >= ts, ids = new Set(DB.prestamos.map(p=>p.id));
    const cob = DB.pagos.filter(x=>ids.has(x.prestamoId) && x.tipo!=='importado' && desde(x)), pre = DB.prestamos.filter(p=>!p.importado && desde(p));
    const hora = new Date(ts).toLocaleString('es-CO',{day:'numeric',month:'short',hour:'numeric',minute:'2-digit'});
    document.getElementById('c0Info').innerHTML = `<div><div class="l">Desde ${hora} se metió</div><div style="font-size:13px;line-height:1.6">${cob.length} pago(s): <b>${fmt(cob.reduce((s,x)=>s+x.monto,0))}</b><br>${pre.length} préstamo(s): <b>${fmt(pre.reduce((s,p)=>s+p.monto,0))}</b></div></div>
      <div><div class="l">Ajuste que se guarda</div><div class="v">${fmt(ajuste)}</div></div>
      <div><div class="l">Disponible queda en</div><div class="v">${fmt(queda)}</div></div>`;
    return {ts, ajuste}; };
  document.getElementById('c0Fec').addEventListener('change', calc); document.getElementById('c0Fec').addEventListener('input', calc); calc();
  document.getElementById('c0Ok').onclick = () => { const {ts, ajuste} = calc();
    if(!isFinite(ts)) return toast('Escoge el día y la hora');
    if(Math.abs(ajuste) < 0.5) return toast('La caja ya estaba en 0 en ese momento');
    const hora = new Date(ts).toLocaleString('es-CO',{day:'numeric',month:'short',hour:'numeric',minute:'2-digit'});
    // el ajuste queda registrado justo antes de esa hora, para que todo lo de después cuente
    const id = S.newId('capital'), obj = {fecha: ymd(new Date(ts)), concepto: `Ajuste de arranque: la caja empieza en 0 desde ${hora}`, valor: ajuste, creado: ts - 1, creadoPor: ME.uid};
    DB.capital.push(Object.assign({id}, obj)); nubeNuevo('capital', id, obj);
    closeModal(); render(); toast(`Listo: la caja empieza en 0 desde ${hora}`); };
}
VIEWS.panel = () => {
  const r = resumen();
  const dias = [];
  const hoy = new Date();
  for(let i=13;i>=0;i--){ const d=new Date(hoy); d.setDate(d.getDate()-i); const s=ymd(d);
    dias.push({s, v: DB.pagos.filter(x=>x.fecha===s && efectivo(x)).reduce((a,x)=>a+x.monto,0)}); }
  const max = Math.max(1,...dias.map(d=>d.v));
  const cobros = cobrosDelDia().slice(0,8);
  const banner = '';
  const total14 = dias.reduce((a,d)=>a+d.v,0);
  const W=600,H=170,pl=6,pr=6,pt=16,pb=24;
  const pts = dias.map((d,i)=>[pl+i*(W-pl-pr)/13, pt+(H-pt-pb)*(1-d.v/max)]);
  const line = pts.map(p=>p.map(n=>n.toFixed(1)).join(',')).join(' ');
  const area = `M${pts[0][0]},${H-pb} L`+line.replace(/ /g,' L')+` L${pts[13][0]},${H-pb} Z`;
  const ic = {
    plus:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    cobrar:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7 7 7-7"/></svg>',
    gasto:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12l7-7 7 7"/></svg>',
    cliente:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="8" r="4"/><path d="M4 20c1.5-4 4.5-6 8-6s6.5 2 8 6"/></svg>'
  };
  return `
  ${banner}
  <div class="head"><div><h1>Panel</h1><p class="sub">${new Date().toLocaleDateString('es-CO',{weekday:'long',day:'numeric',month:'long',year:'numeric'})}</p></div>
  <div class="row"><button class="btn" onclick="modalPago()">Registrar pago</button><button class="btn pri" onclick="modalPrestamo()">+ Nuevo préstamo</button></div></div>
  <div class="hero">
    <div class="card balance">
      <div class="l">Disponible para nuevos créditos</div>
      <div class="v" style="${r.caja<0?'color:var(--red)':''}">${fmt(r.caja)}</div>
      <div class="n">Plata real en mano: capital + lo cobrado + ingresos − lo prestado − gastos${cobradores().length?'<br>Es la suma de la caja de la oficina y la de cada ruta (abajo).':''}</div>
      ${isCeo()&&(r.caja<-0.5||cajaHasta(todayStr())<-0.5)?`<div class="no-print" style="margin-top:10px"><button class="btn sm" onclick="arrancarCajaEnCero()">Empezar la caja en 0 desde hoy</button><div class="muted" style="font-size:11.5px;margin-top:4px">Sale negativo porque no se registró con cuánta plata empezó el negocio.</div></div>`:''}
      <div class="acciones">
        <button class="accion main" onclick="modalPrestamo()"><i>${ic.plus}</i>Prestar</button>
        <button class="accion" onclick="modalPago()"><i>${ic.cobrar}</i>Cobrar</button>
        <button class="accion" onclick="modalMovimiento('ingreso')"><i>${ic.cobrar}</i>Ingreso</button>
        <button class="accion" onclick="modalSalida()"><i>${ic.gasto}</i>Egreso</button>
        <button class="accion" onclick="modalCliente()"><i>${ic.cliente}</i>Cliente</button>
      </div>
    </div>
    <div class="kpis">
      <div class="kpi sky"><div class="l">Plata en la calle (capital + intereses)</div><div class="v">${fmt(r.cartera)}</div><div class="n">${r.activos} préstamos activos · sin multas<br>Prestado (capital): <b>${fmt(r.capCalle)}</b><br>Utilidad (intereses): <b>${fmt(Math.max(0, r.cartera - r.capCalle))}</b></div></div>
      <div class="kpi cream"><div class="l">Cobrado hoy</div><div class="v">${fmt(r.recaudoHoy)}</div><div class="n">Ayer ${fmt(r.recaudoAyer)} · 7 días ${fmt(r.recaudo7)}<br>Total cobrado: ${fmt(r.recaudo)}</div></div>
      <div class="kpi card"><div class="l">Gastos del mes</div><div class="v">${fmt(r.gastosMes)}</div><div class="n">Total gastado: ${fmt(r.salidas)}</div></div>
      <div class="kpi card"><div class="l">Multas (aparte)</div><div class="v" style="color:var(--amber)">${fmt(r.multasPend)}</div><div class="n">${(DB.config.multa||{}).activa?`Por cobrar en ${r.conMulta} crédito(s). No suma a la calle ni a la caja.<br>Ya cobradas: ${fmt(r.multasCobradas)}`:`Las multas están apagadas.${isCeo()?' <a href="#" onclick="go(\'ajustes\');return false" style="color:var(--amber)">Activar</a>':''}`}</div></div>
      <div class="kpi hl"><div class="l">Utilidad (intereses cobrados)</div><div class="v">${fmt(r.utilidad)}</div><div class="n">Después de gastos: ${fmt(r.utilidadNeta)}</div></div>
      <div class="kpi card"><div class="l">En mora</div><div class="v" style="color:${r.mora>0?'var(--red)':'inherit'}">${fmt(r.mora)}</div><div class="n">${r.enMora} préstamos atrasados</div></div>
    </div>
  </div>
  <div class="grid2">
    <div class="card pad">
      <div class="row" style="margin-bottom:6px"><h2 style="margin:0">${verPorRutas()?'Cobros de hoy por ruta':'Cobros pendientes de hoy'}</h2><span class="spacer"></span><button class="btn sm" data-go="cobros">${verPorRutas()?'Ver rutas':'Ver todos'}</button></div>
      ${verPorRutas() ? tablaRutasHoy() : cobros.length? `<div class="tablewrap"><table><tbody>
      ${cobros.map(c=>`<tr><td><div class="who">${ava(nombreCliente(c.p.clienteId))}<div>${esc(nombreCliente(c.p.clienteId))}<div class="muted" style="font-size:12px">${c.p.periodo.toLowerCase()} · cuota ${fmt(c.p.valorCuota)}</div></div></div></td>
        <td>${pill(c.e)}</td><td class="num"><b>${fmt(c.cobrar)}</b></td>
        <td class="right">${c.cobrar>0.5?`<button class="btn sm pri" onclick="modalPago('${c.p.id}')">Cobrar</button>`:`<span class="pill p-ok">Pagó ${fmt(c.pagadoHoy)}</span>`}</td></tr>`).join('')}
      </tbody></table></div>` : `<div class="empty">No hay cobros pendientes para hoy.</div>`}
    </div>
    <div class="card pad">
      <div class="row"><h2 style="margin:0">Recaudo últimos 14 días</h2><span class="spacer"></span><span class="pill p-ok">${fmt(total14)}</span></div>
      <svg class="linechart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
        <defs><linearGradient id="limeFade" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#c8f169" stop-opacity=".35"/><stop offset="1" stop-color="#c8f169" stop-opacity="0"/></linearGradient></defs>
        <path class="area" d="${area}"/>
        <polyline class="ln" points="${line}" vector-effect="non-scaling-stroke"/>
      </svg>
      <div class="row muted" style="justify-content:space-between;font-size:11px;margin-top:4px">${dias.filter((d,i)=>i%2===1).map(d=>`<span>${parseD(d.s).getDate()}</span>`).join('')}</div>
      <div class="detail-grid" style="margin:18px 0 0">
        <div><div class="l">Capital</div><div class="v">${fmt(r.capital)}</div></div>
        <div><div class="l">Total prestado</div><div class="v">${fmt(r.prestado)}</div></div>
        <div><div class="l">Salidas</div><div class="v">${fmt(r.salidas)}</div></div>
        <div><div class="l">Efectivo total</div><div class="v">${fmt(r.efectivoTotal)}</div></div>
        <div><div class="l">En las rutas</div><div class="v" style="color:var(--amber)">${fmt(cobradores().reduce((s,u)=>s+cuadreCobrador(u.id).enMano,0))}</div></div>
      </div>
    </div>
  </div>
  ${tablaCajasRutas()}
  ${resumenRutasPanel()}
  <div class="card pad" style="margin-top:16px">
    <div class="row" style="margin-bottom:6px"><h2 style="margin:0">Últimos movimientos</h2><span class="spacer"></span><button class="btn sm" data-go="movimientos">Ver todos</button></div>
    ${(()=>{const ms=movimientos().slice(-6).reverse(); return ms.length?`<div class="tablewrap"><table><tbody>${ms.map(filaMov).join('')}</tbody></table></div>`:'<div class="empty">Aún no hay movimientos.</div>';})()}
  </div>`;
};

const AVA_COL=['#c8f169','#cfe4f4','#efeac2','#f5c7d9','#c9c3f7','#bdeee0'];
function ava(nombre){
  const n=String(nombre||'?').trim(); const parts=n.split(/\s+/);
  const ini=((parts[0]||'?')[0]+((parts[1]||'')[0]||'')).toUpperCase();
  let h=0; for(const ch of n) h=(h*31+ch.charCodeAt(0))>>>0;
  return `<span class="ava" style="background:${AVA_COL[h%AVA_COL.length]}">${esc(ini)}</span>`;
}

// "3 días" en los diarios (días de cobro sin pagar); "2 cuotas" en semanal, quincenal y mensual
function textoMora(e){
  if(e.periodo && e.periodo!=='DIARIO'){ const n=Math.max(1, e.cuotasSinPagar||e.cuotasAtraso||1); return `${n} cuota${n>1?'s':''}`; }
  const d=Math.max(1, e.diasMora||1); return `${d} día${d>1?'s':''}`;
}
function textoMoraLargo(e){
  const n=Math.max(1, e.cuotasSinPagar||e.cuotasAtraso||1);
  return `${n} cuota${n>1?'s':''} sin pagar · la primera hace ${e.diasCalendario||0} día${e.diasCalendario===1?'':'s'}`;
}
const moraLeve = e => (e.periodo && e.periodo!=='DIARIO') ? (e.cuotasSinPagar||1)<=1 : Math.max(1, e.diasMora||1)<=3;
function pill(e){
  if(e.estado==='Pagado') return '<span class="pill p-pag">Pagado</span>';
  if(e.estado==='Castigado') return '<span class="pill p-mora">Castigado</span>';
  // al día en verde · mora de 1 a 3 días en naranja · más de 3 días en rojo
  if(e.estado==='En mora') return `<span class="pill ${moraLeve(e)?'p-mora1':'p-mora'}" title="${esc(textoMoraLargo(e))}">Mora · ${textoMora(e)}</span>`;
  if(e.venceHoy && e.atraso>0) return '<span class="pill p-hoy">Paga hoy</span>';
  return '<span class="pill p-ok">Al día</span>';
}

function filtroCobrador(vista){
  if(!isAdmin() || !cobradores().length) return '';
  const v=viewState.cob??'';
  return `<select class="input" style="width:auto" onchange="go('${vista}',Object.assign({},viewState,{cob:this.value}))">
    <option value="" ${v===''?'selected':''}>${verPorRutas()?'— Escoger ruta —':'Todas las rutas'}</option><option value="_yo" ${v==='_yo'?'selected':''}>Sin asignar (míos)</option>
    ${cobradores().map(u=>`<option value="${u.id}" ${v===u.id?'selected':''}>${esc(rutaCompleta(u))}</option>`).join('')}</select>`;
}
function pasaFiltroCob(cobradorId){
  const v=viewState.cob||''; if(!v) return true;
  return v==='_yo' ? !cobradorId : cobradorId===v;
}
/* estado en la lista del día: si le toca cuota ese día se dice "Paga hoy", y la mora va al lado (no en vez de) */
function pillDia(c){
  if(c.e.estado==='En mora' && (c.hoyCobrar||0)>0.5)
    return `<span class="pill p-hoy">Paga hoy</span> <span class="pill ${moraLeve(c.e)?'p-mora1':'p-mora'}" title="${esc(textoMoraLargo(c.e))}">+ mora ${textoMora(c.e)}</span>`;
  return pill(c.e);
}
function cobroCard(c, fecha){
  const cl=clienteById(c.p.clienteId)||{};
  const tel=(cl.tel1||'').replace(/[^\d+]/g,'');
  return `<div class="card cobro">
    <div class="who" onclick="modalDetalle('${c.p.id}')" style="cursor:pointer">${ava(cl.nombre)}<div style="min-width:0;flex:1"><b>${esc(cl.nombre||'(sin cliente)')}</b><div class="muted" style="font-size:12.5px">${esc(cl.direccion||'Sin dirección')}</div></div><span style="display:flex;flex-wrap:wrap;gap:4px;justify-content:flex-end">${pillDia(c)}</span></div>
    <div class="cobro-nums">
      <div><span>Cuota</span><b>${fmt(c.p.valorCuota)}</b></div>
      <div><span>Cuota de hoy</span><b>${fmt(c.hoyCobrar||0)}</b>${c.mora>0.5?`<em style="font-style:normal;font-size:11.5px;display:block;color:var(--red)">+ mora ${fmt(c.mora)}</em>`:''}</div>
      <div><span>Debe en total</span><b>${fmt(c.e.saldoCuotas)}</b>${c.e.multaPend>0.5?`<em style="font-style:normal;font-size:11.5px;color:var(--amber)">+ multa ${fmt(c.e.multaPend)}</em>`:''}</div>
    </div>
    <div class="row">
      ${tel?`<a class="btn sm" href="tel:${esc(tel)}">Llamar</a>`:''}${btnUbicRuta(cl)}
      ${puedeRenovar(c.p)?`<button class="btn sm" onclick="modalRenovacion('${c.p.id}')">Renovar</button>`:''}
      ${c.e.estado==='Pagado'&&(isAdmin()||!miRutaCerrada())?`<button class="btn sm" onclick="modalPrestamo(null,'${c.p.clienteId}')">Crédito nuevo</button>`:''}
      <span class="spacer"></span>
      ${c.pagadoHoy?`<span class="pill p-ok">Pagó ${fmt(c.pagadoHoy)}</span>`:chipVisita(c.p, fecha)}
      ${c.cobrar>0.5&&!c.pagadoHoy&&!visitaDe(c.p.id, fecha)?`<button class="btn sm" onclick="modalNoPago('${c.p.id}','${fecha}')">No pagó</button>`:''}
      ${c.cobrar>0.5&&!c.pagadoHoy&&!diaDado(c.p.id, fecha)&&c.e.venceHoy&&puedeDarDia()?`<button class="btn sm" onclick="modalDarDia('${c.p.id}','${fecha}')">Dar día</button>`:''}
      ${c.cobrar>0.5?`<button class="btn pri" onclick="modalPago('${c.p.id}',null,'${fecha}')">Cobrar</button>`:(c.e.saldo>0.5?`<button class="btn pri" onclick="modalPago('${c.p.id}',null,'${fecha}')">Abonar</button>`:'')}
    </div>${(()=>{ const ed = c.e.pagos.filter(x=>x.fecha===fecha && efectivo(x) && puedeEditarPago(x));
      return ed.length ? `<div class="row" style="gap:6px;border-top:1px dashed var(--line,rgba(127,127,127,.25));padding-top:8px"><span class="muted" style="font-size:12.5px">Pagos de hoy:</span>${ed.map(x=>`<button class="btn sm ghost" onclick="modalPago(null,'${x.id}')">✎ ${fmt(x.monto)}${x.creado?' · '+new Date(x.creado).toLocaleTimeString('es-CO',{hour:'numeric',minute:'2-digit'}):''}</button>`).join('')}</div>` : ''; })()}</div>`;
}
VIEWS.cobros = () => {
  const fecha = viewState.fecha || todayStr();
  const ordenC = c => Number((clienteById(c.p.clienteId)||{}).orden)||1e9;
  const dia = cobrosDelDia(fecha).filter(c=>pasaFiltroCob(c.p.cobradorId)).sort((a,b)=>ordenC(a)-ordenC(b) || b.e.atraso-a.e.atraso);
  const q = sinTildes(viewState.q||'').trim();
  const tab = ['hechos','adel'].includes(viewState.tab) ? viewState.tab : 'pend';
  // en la ruta del día salen todos los que deben algo: la cuota de hoy y los que están en mora (el que no paga vuelve a salir al día siguiente)
  const porVisitar = dia.filter(c=>!rutaVisitado(c, fecha));
  const soloMora = [];
  // visitado de verdad: pagó, quedó como "no pagó" o se le dio el día. Los que ya tienen la cuota cubierta (abonos
  // adelantados) no cuentan como visitados: van aparte como "Adelantados"
  const visitaReal = c => c.pagadoHoy > 0.5 || !!visitaDe(c.p.id, fecha) || !!diaDado(c.p.id, fecha);
  const hechos = dia.filter(visitaReal);
  const adelantados = dia.filter(c=>!visitaReal(c) && rutaVisitado(c, fecha));
  const list = q ? buscarCobro(q, fecha) : (tab==='hechos' ? hechos : tab==='mora' ? soloMora : tab==='adel' ? adelantados : porVisitar);
  const visitados = hechos.length;
  const tarjetas = !isAdmin() || movil();
  const totalCobrar = dia.filter(c=>!rutaVisitado(c, fecha)).reduce((s,c)=>s+(c.hoyCobrar||0),0);   // solo cuotas del día que faltan
  const totalMora = dia.reduce((s,c)=>s+(rutaVisitado(c, fecha) && c.pagadoHoy>0.5 ? 0 : (c.mora||0)),0);
  const totalPagado = dia.reduce((s,c)=>s+c.pagadoHoy,0);
  const vacio = q ? 'Ningún crédito activo coincide con esa búsqueda.'
    : !dia.length ? 'Nada que cobrar en esta fecha.'
    : tab==='hechos' ? 'Todavía no hay clientes visitados ni pagos en esta fecha.'
    : tab==='mora' ? 'No hay clientes que solo deban mora sin visitar.'
    : tab==='adel' ? 'Nadie tiene la cuota de este día pagada por adelantado.'
    : (!isAdmin() && miRutaAbierta() && !miRutaCerrada(fecha) && fecha===todayStr()) ? '¡Listo! Visitaste a todos los clientes. Ya puedes cerrar la ruta del día.' : 'No queda nadie por visitar en esta fecha.';
  const tabBtn = (k, t, n) => `<button class="${tab===k?'on':''}" onclick="go('cobros',Object.assign({},viewState,{tab:'${k}'}))">${t} · ${n}</button>`;
  const tabs = q ? '' : `<div class="seg" style="margin:0 0 14px;flex-wrap:wrap">${tabBtn('pend','Por visitar',porVisitar.length)}${tabBtn('hechos','Visitados y pagados',hechos.length)}${adelantados.length||tab==='adel'?tabBtn('adel','Adelantados',adelantados.length):''}</div>`;
  return `
  <div class="head"><div><h1>${isAdmin()?'Cobros del día':'Mi ruta'}</h1><p class="sub">Cuotas que vencen y préstamos atrasados. Marca el pago apenas cobres.</p></div>
  <div class="row">${isAdmin()?'':`${puedePrestarRuta()?`<button class="btn pri" onclick="modalPrestamo()">+ Crédito nuevo</button>`:''}<button class="btn ${puedePrestarRuta()?'':'pri'}" onclick="elegirRenovacion()">Solicitar renovación</button>`}${isAdmin()?'':`<button class="btn" onclick="go('prestamos',{dia:'${fecha}'})">Lo que presté ${fecha===todayStr()?'hoy':'ese día'}</button>`}${isAdmin()?'':'<button class="btn" onclick="modalEnrutar()">Orden de visita</button><button class="btn" data-go="avisos">Avisar a clientes</button>'}${filtroCobrador('cobros')}<input type="date" class="input" style="width:auto" value="${fecha}" onchange="go('cobros',Object.assign({},viewState,{fecha:this.value}))">${isNative()?'':'<button class="btn no-print" onclick="window.print()">Imprimir ruta</button>'}</div></div>
  ${bloqueAperturaRuta(fecha)}
  <div class="kpis">
    ${!isAdmin()?bloqueDisponibleRuta():''}
    <div class="kpi sky"><div class="l">Visitados</div><div class="v">${visitados} de ${porVisitar.length+visitados}</div><div class="progress" style="margin-top:8px"><i style="width:${porVisitar.length+visitados?visitados/(porVisitar.length+visitados)*100:0}%"></i></div>${adelantados.length?`<div class="n">+ ${adelantados.length} con la cuota adelantada</div>`:''}</div>
    <div class="kpi cream"><div class="l">Cuotas por cobrar hoy</div><div class="v">${fmt(totalCobrar)}</div><div class="n">Solo las cuotas de este día</div></div>
    <div class="kpi"><div class="l">En mora (aparte)</div><div class="v" style="color:${totalMora>0.5?'var(--red)':'inherit'}">${fmt(totalMora)}</div><div class="n">De días anteriores · no suma al día</div></div>
    <div class="kpi hl"><div class="l">Cobrado ese día</div><div class="v">${fmt(totalPagado)}</div></div>
  </div>
  <div class="toolbar"><input class="input search" id="qCob" placeholder="Buscar cliente por nombre o cédula para cobrar o abonar" value="${esc(viewState.q||'')}">${q?`<span class="muted" style="font-size:13px">${list.length} crédito(s) activo(s) · puedes abonar aunque hoy no le toque cuota</span><button class="btn sm" onclick="go('cobros',Object.assign({},viewState,{q:''}))">Limpiar</button>`:''}</div>
  ${bloqueNotasRuta()}
  ${miRutaCerrada(fecha)?'<div class="banner">Tu ruta de este día ya está cerrada. Para registrar algo más, pídele a la oficina que la reabra.</div>':''}
  ${!isAdmin()?bloqueRenovacionesCobrador():(DB.renovaciones.some(r=>r.estado==='pendiente')?`<div class="banner">Hay ${DB.renovaciones.filter(r=>r.estado==='pendiente').length} solicitud(es) de renovación esperando aprobación. <button class="btn sm" data-go="renovaciones">Revisar</button></div>`:'')}
  ${verPorRutas() && !viewState.cob && !q ? selectorRutas('cobros', fecha) : `${tabs}
  ${tarjetas ? (list.length? `<div class="cobros-grid">${list.map(c=>cobroCard(c,fecha)).join('')}</div>` : `<div class="card"><div class="empty">${vacio}</div></div>`) : `<div class="card">
  ${list.length? `<div class="tablewrap"><table><thead><tr><th>Cliente</th><th>Teléfono / Dirección</th><th>Estado</th><th class="num">Cuota</th><th class="num">Cuota de hoy</th><th class="num">Saldo</th><th class="num">Pagó</th><th></th></tr></thead><tbody>
  ${list.map(c=>{const cl=clienteById(c.p.clienteId)||{};return `<tr>
    <td><div class="who">${ava(cl.nombre)}<div><b>${esc(cl.nombre||'(sin cliente)')}</b><div class="muted" style="font-size:12px">${c.p.periodo.toLowerCase()}${cobradores().length?' · '+esc(nombreRuta(c.p.cobradorId)):''}</div></div></div></td>
    <td>${esc(cl.tel1||'')}<div class="muted" style="font-size:12px">${esc(cl.direccion||'')}</div></td>
    <td>${pillDia(c)}</td><td class="num">${fmt(c.p.valorCuota)}</td><td class="num">${fmt(c.hoyCobrar||0)}${c.mora>0.5?`<div style="font-size:12px;color:var(--red)">+ mora ${fmt(c.mora)}</div>`:''}</td>
    <td class="num">${fmt(c.e.saldo)}</td><td class="num">${c.pagadoHoy?fmt(c.pagadoHoy):'—'}</td>
    <td class="right no-print" style="white-space:nowrap">${c.pagadoHoy?'':chipVisita(c.p, fecha)+' '}${c.cobrar>0.5&&!c.pagadoHoy&&!visitaDe(c.p.id, fecha)?`<button class="btn sm" onclick="modalNoPago('${c.p.id}','${fecha}')">No pagó</button> `:''}${c.cobrar>0.5?`<button class="btn sm pri" onclick="modalPago('${c.p.id}',null,'${fecha}')">Cobrar</button>`:`${c.pagadoHoy?'<span class="pill p-ok">Cobrado</span> ':''}<button class="btn sm${c.pagadoHoy?'':' pri'}" onclick="modalPago('${c.p.id}',null,'${fecha}')">Abonar</button>`} <button class="btn sm" onclick="modalDetalle('${c.p.id}')">Ver</button></td></tr>`}).join('')}
  </tbody></table></div>` : `<div class="empty">${vacio}</div>`}
  </div>`}`}`;
};

function sinTildes(t){ return String(t||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase(); }
/* créditos activos que coinciden por nombre o cédula, toque o no cuota ese día */
function buscarCobro(q, fecha){
  const qd = q.replace(/\D/g,'');
  const out=[];
  for(const p of DB.prestamos){
    if(!pasaFiltroCob(p.cobradorId)) continue;
    const cl = clienteById(p.clienteId)||{};
    const ok = sinTildes(cl.nombre).includes(q) || (qd && String(cl.cedula||'').replace(/\D/g,'').includes(qd));
    if(!ok) continue;
    const e = estadoPrestamo(p, fecha);
    if(e.estado==='Pagado' || e.estado==='Castigado') continue;
    const pagadoHoy = e.pagos.filter(x=>x.fecha===fecha && efectivo(x)).reduce((s,x)=>s+x.monto,0);
    out.push({p,e,pagadoHoy,cobrar:e.atraso});
  }
  return out.sort((a,b)=>sinTildes(nombreCliente(a.p.clienteId)).localeCompare(sinTildes(nombreCliente(b.p.clienteId))));
}
AFTER.cobros = () => {
  const i = document.getElementById('qCob'); if(!i) return;
  i.addEventListener('input', ()=>{ viewState.q=i.value; const pos=i.selectionStart; render(); const j=document.getElementById('qCob'); if(j){ j.focus(); j.setSelectionRange(pos,pos); } });
};

/* ---------- de dónde salió la plata de cada crédito ---------- */
function origenCredito(p){
  if(p.importado) return {k:'imp', efectivo:0, html:'<span class="muted">Importado de otro sistema</span>'};
  if(p.renovacionDe){
    const r = DB.renovaciones.find(x=>x.nuevoPrestamoId===p.id) || {};
    const exc = Number(r.excedente ?? (p.monto - (p.saldoCancelado||0))) || 0;
    const ent = r.entregadoPor ? userById(r.entregadoPor) : null;
    const quien = r.estado==='aprobada' ? `${esc(nombreRuta(r.cobradorId))} (por entregar)` : ent && ent.rol==='cobrador' ? 'caja de '+esc(nombreRuta(ent.id)) : 'la oficina';
    return {k:'ren', efectivo: r.medioEntrega==='transferencia' ? 0 : exc,
      html:`<span class="pill p-pag">Renovación</span> cruzó ${fmt(p.saldoCancelado ?? r.saldoCancelado ?? 0)} de la deuda y entregó <b>${fmt(exc)}</b> de ${quien}${r.medioEntrega==='transferencia'?' por transferencia':r.estado==='entregada'?' en efectivo':''}`};
  }
  const fuente = p.fuente || (p.cobradorId && p.creadoPor===p.cobradorId ? 'ruta' : 'oficina');
  if(fuente==='ruta') return {k:'ruta', efectivo:p.monto, html:`<span class="pill p-ok">Caja de ruta</span> ${esc(nombreRuta(p.cobradorId))}`};
  return {k:'ofi', efectivo:p.monto, html:`<span class="pill p-hoy">Oficina</span>${p.cobradorId?` <span class="muted">· lo cobra ${esc(nombreRuta(p.cobradorId))}</span>`:''}`};
}
function resumenPrestamosDia(ps, dia){
  const clientes = new Set(ps.map(p=>p.clienteId)).size;
  const o = ps.map(p=>({p, o:origenCredito(p)}));
  const suma = k => o.filter(x=>x.o.k===k);
  const nuevos = o.filter(x=>x.o.k!=='ren' && x.o.k!=='imp'), ren = suma('ren');
  const porRuta = {};
  for(const x of suma('ruta')) porRuta[x.p.cobradorId] = (porRuta[x.p.cobradorId]||0) + x.p.monto;
  return `<div class="kpis" style="margin-bottom:12px">
    <div class="kpi sky"><div class="l">${dia===todayStr()?'Hoy':fdate(dia)}</div><div class="v">${clientes} cliente${clientes===1?'':'s'}</div><div class="n">${ps.length} crédito(s) · ${nuevos.length} nuevo(s) · ${ren.length} renovación(es)</div></div>
    <div class="kpi hl"><div class="l">Valor prestado</div><div class="v">${fmt(ps.reduce((s,p)=>s+p.monto,0))}</div><div class="n">Efectivo que salió: ${fmt(o.reduce((s,x)=>s+x.o.efectivo,0))}</div></div>
    <div class="kpi cream"><div class="l">De dónde salió</div><div class="v" style="font-size:15px;line-height:1.5">
      ${Object.keys(porRuta).map(id=>`${esc(nombreRuta(id))}: <b>${fmt(porRuta[id])}</b>`).join('<br>')}${suma('ofi').length?`${Object.keys(porRuta).length?'<br>':''}Oficina: <b>${fmt(suma('ofi').reduce((s,x)=>s+x.p.monto,0))}</b>`:''}
      ${ren.length?`<br>Renovaciones (entregado): <b>${fmt(ren.reduce((s,x)=>s+(Number((DB.renovaciones.find(r=>r.nuevoPrestamoId===x.p.id)||{}).excedente)||0),0))}</b>`:''}${!ps.length?'—':''}</div></div>
  </div>`;
}
VIEWS.prestamos = () => {
  const q = (viewState.q||'').toLowerCase();
  const f = viewState.f||'activos';
  let rows = DB.prestamos.filter(p=>pasaFiltroCob(p.cobradorId)).map(p=>({p,e:estadoPrestamo(p),c:clienteById(p.clienteId)||{}}));
  if(q) rows = rows.filter(r=>(r.c.nombre||'').toLowerCase().includes(q) || (r.c.cedula||'').includes(q));
  const dia = viewState.dia || '';
  if(dia) rows = rows.filter(r=>r.p.fecha===dia);                     // por día se ven todos los que se hicieron ese día, sin importar su estado
  else {
  if(f==='activos') rows = rows.filter(r=>r.e.estado!=='Pagado');
  if(f==='mora') rows = rows.filter(r=>r.e.estado==='En mora');
  if(f==='pagados') rows = rows.filter(r=>r.e.estado==='Pagado');
  }
  rows.sort((a,b)=>b.p.fecha.localeCompare(a.p.fecha));
  const fb = (k,t)=>`<button class="btn sm ${f===k&&!dia?'pri':''}" onclick="go('prestamos',Object.assign({},viewState,{f:'${k}'}))">${t}</button>`;
  return `
  <div class="head"><div><h1>Préstamos</h1><p class="sub">${DB.prestamos.length} préstamos registrados</p></div>
  ${isAdmin()?`<div class="row"><button class="btn" onclick="exportCSV('prestamos')">Exportar a Excel</button><button class="btn pri" onclick="modalPrestamo()">+ Nuevo préstamo</button></div>`:(puedePrestarRuta()?`<div class="row"><button class="btn pri" onclick="modalPrestamo()">+ Crédito nuevo</button></div>`:'')}</div>
  <div class="toolbar">
    <input class="input search" id="qPrest" placeholder="Buscar por nombre o cédula" value="${esc(viewState.q||'')}">
    ${filtroCobrador('prestamos')}
    ${fb('activos','Activos')}${fb('mora','En mora')}${fb('pagados','Pagados')}${fb('todos','Todos')}
    <span class="row" style="gap:6px;flex-wrap:nowrap"><span class="muted" style="font-size:13px">Día</span><input type="date" class="input" style="width:auto" value="${dia}" onchange="go('prestamos',Object.assign({},viewState,{dia:this.value}))">
      ${dia?`<button class="btn sm" onclick="go('prestamos',Object.assign({},viewState,{dia:''}))">Quitar</button>`:`<button class="btn sm" onclick="go('prestamos',Object.assign({},viewState,{dia:todayStr()}))">Hoy</button>`}</span>
  </div>
  ${dia ? resumenPrestamosDia(rows.map(r=>r.p), dia) : ''}
  ${verPorRutas() && !viewState.cob && !q && !dia ? selectorRutas('prestamos') : movil() ? (rows.length?`<div class="cobros-grid">${rows.map(({p,e,c})=>`<div class="card cobro" onclick="modalDetalle('${p.id}')" style="cursor:pointer">
      <div class="who">${ava(c.nombre)}<div style="min-width:0;flex:1"><b>${esc(c.nombre||'(sin cliente)')}</b><div class="muted" style="font-size:12.5px">${fdate(p.fecha)} · ${p.cuotas} cuotas ${p.periodo.toLowerCase()}</div></div>${pill(e)}</div>
      <div style="font-size:12.5px">${origenCredito(p).html}</div>
      <div class="cobro-nums"><div><span>Prestado</span><b>${fmt(p.monto)}</b></div><div><span>Cuota</span><b>${fmt(p.valorCuota)}</b></div><div><span>Saldo</span><b>${fmt(e.saldo)}</b></div></div>
      <div><div class="progress"><i style="width:${Math.min(100,e.pagado/e.totalReal*100)}%"></i></div><div class="muted" style="font-size:11.5px;margin-top:4px">${e.cuotasPagadas} de ${p.cuotas} cuotas pagadas</div></div>${puedeRenovar(p)?`<div class="row"><span class="spacer"></span><button class="btn sm" onclick="event.stopPropagation();modalRenovacion('${p.id}')">${isAdmin()?'Renovar':'Solicitar renovación'}</button></div>`:''}</div>`).join('')}</div>`:`<div class="card"><div class="empty">${DB.prestamos.length?'No hay préstamos con ese filtro.':(isAdmin()?'Aún no hay préstamos.':'Todavía no tienes préstamos asignados.')}</div></div>`) : `<div class="card">
  ${rows.length? `<div class="tablewrap"><table><thead><tr><th>Deudor</th><th>Fecha</th><th class="num">Valor</th><th class="num">% Int.</th><th>Periodo</th><th class="num">Cuota</th><th>Avance</th><th class="num">Saldo</th><th>De dónde salió la plata</th><th>Estado</th></tr></thead><tbody>
  ${rows.map(({p,e,c})=>`<tr class="click" onclick="modalDetalle('${p.id}')">
    <td><div class="who">${ava(c.nombre)}<div><b>${esc(c.nombre||'(sin cliente)')}</b><div class="muted" style="font-size:12px">${esc(c.cedula||'')}${isAdmin()&&cobradores().length?' · '+esc(nombreRuta(p.cobradorId)):''}</div></div></div></td>
    <td>${fdate(p.fecha)}</td><td class="num">${fmt(p.monto)}</td><td class="num">${fmtN(p.tasa)}%</td>
    <td>${p.periodo.charAt(0)+p.periodo.slice(1).toLowerCase()} · ${p.cuotas}</td><td class="num">${fmt(p.valorCuota)}</td>
    <td style="min-width:110px"><div class="progress"><i style="width:${Math.min(100,e.pagado/e.totalReal*100)}%"></i></div><div class="muted" style="font-size:11px;margin-top:3px">${e.cuotasPagadas}/${p.cuotas} cuotas</div></td>
    <td class="num">${fmt(e.saldo)}</td><td style="font-size:12.5px;max-width:220px">${origenCredito(p).html}</td><td>${pill(e)}</td></tr>`).join('')}
  </tbody></table></div>` : `<div class="empty">${DB.prestamos.length?'No hay préstamos con ese filtro.':(isAdmin()?'Aún no hay préstamos. Crea el primero con “+ Nuevo préstamo”.':'Todavía no tienes préstamos asignados.')}</div>`}
  </div>`}`;
};
AFTER.prestamos = () => {
  const i = document.getElementById('qPrest');
  i.addEventListener('input', ()=>{ viewState.q=i.value; const pos=i.selectionStart; render(); const j=document.getElementById('qPrest'); j.focus(); j.setSelectionRange(pos,pos); });
};

/* ---------- clientes en varias rutas ---------- */
// la misma persona (misma cédula) en dos rutas, o un cliente con créditos activos en una ruta distinta a la suya
const cedNorm = c => { const x=String((c&&c.cedula)||'').replace(/[^0-9a-z]/gi,'').toUpperCase(); return (x.length>=5 && !/^0+$/.test(x)) ? x : ''; };
let _ixR = null, _ixKey = '';
function indiceRutasCliente(){
  const key = DB.clientes.length+':'+DB.prestamos.length+':'+DB.pagos.length;
  if(_ixR && _ixKey===key && _ixR._c===DB.clientes && _ixR._p===DB.prestamos) return _ixR;
  const porCed = {}, porCli = {};
  const add = (k, r) => { (porCed[k] = porCed[k] || new Set()).add(r||''); };
  for(const c of DB.clientes){ const k=cedNorm(c); if(k) add(k, c.cobradorId); }
  for(const p of DB.prestamos){
    if(!p.clienteId) continue; const e=estadoPrestamo(p); if(e.estado==='Pagado' || e.estado==='Castigado') continue;
    const c = clienteById(p.clienteId); if(!c) continue;
    const k = cedNorm(c); if(k) add(k, p.cobradorId); else (porCli[c.id] = porCli[c.id] || new Set()).add(p.cobradorId||'');
  }
  _ixR = {porCed, porCli, _c:DB.clientes, _p:DB.prestamos}; _ixKey = key; return _ixR;
}
function otrasRutas(c){
  if(!c) return [];
  const ix = indiceRutasCliente(), k = cedNorm(c), mia = c.cobradorId||'';
  const set = new Set([...(k && ix.porCed[k] || []), ...(ix.porCli[c.id] || [])]);
  set.delete(mia); return [...set];
}
const enVariasRutas = c => otrasRutas(c).length>0;
function chipOtrasRutas(c){
  const o = otrasRutas(c); if(!o.length || !isAdmin()) return '';
  return `<span class="pill p-hoy" title="La misma persona tiene registro o créditos en otra ruta">También en ${esc(o.map(r=>r?nombreRuta(r):'oficina').join(', '))}</span>`;
}
function saldoCliente(c){ return DB.prestamos.filter(p=>p.clienteId===c.id).reduce((s,p)=>{const e=estadoPrestamo(p);return s+(e.estado==='Castigado'?0:e.saldoCuotas);},0); }

VIEWS.clientes = () => {
  const q=(viewState.q||'').toLowerCase(), soloDup = !!viewState.dup;
  let rows = DB.clientes.filter(c=>pasaFiltroCob(c.cobradorId)).filter(c=>!q || (c.nombre||'').toLowerCase().includes(q) || (c.cedula||'').includes(q) || (c.tel1||'').includes(q));
  const nDup = isAdmin() ? DB.clientes.filter(enVariasRutas).length : 0;
  if(soloDup) rows = rows.filter(enVariasRutas);
  rows.sort((a,b)=> soloDup ? (cedNorm(a)||a.nombre||'').localeCompare(cedNorm(b)||b.nombre||'') : (a.nombre||'').localeCompare(b.nombre||''));
  // apilados por ruta cuando se ven todas
  const agrupar = isAdmin() && !viewState.cob && !soloDup && cobradores().length>0;
  let grupos = [{id:null, rows}];
  if(agrupar){
    const orden = [...cobradores().map(u=>u.id), ''];
    grupos = orden.map(id=>({id, rows: rows.filter(c=>(c.cobradorId||'')===id && (id!=='' || !userById(c.cobradorId)))}))
      .concat([{id:'?', rows: rows.filter(c=>c.cobradorId && !cobradores().some(u=>u.id===c.cobradorId))}]).filter(g=>g.rows.length);
  }
  const tituloG = g => g.id===null ? '' : g.id==='' ? 'Sin ruta (oficina)' : g.id==='?' ? 'Ruta que ya no existe' : rutaCompleta(userById(g.id));
  const cabG = (g, cols) => g.id===null ? '' : `<tr class="grupo-ruta"><td colspan="${cols}"><div class="row" style="gap:10px"><b>${esc(tituloG(g))}</b><span class="muted">${g.rows.length} cliente(s) · saldo ${fmt(g.rows.reduce((s,c)=>s+saldoCliente(c),0))}</span></div></td></tr>`;
  const cols = isAdmin()?12:11;
  const fila = c=>{const ps=DB.prestamos.filter(p=>p.clienteId===c.id);const saldo=saldoCliente(c);return `<tr>
    <td><div class="who">${ava(c.nombre)}<div><b>${esc(c.nombre)}</b>${c.obs?`<div class="muted" style="font-size:12px">${esc(c.obs)}</div>`:''}${chipOtrasRutas(c)?`<div style="margin-top:3px">${chipOtrasRutas(c)}</div>`:''}</div></div></td><td>${esc(c.cedula)}</td><td>${esc(c.tel1)}</td><td>${esc(c.tel2)}</td>
    <td>${esc(c.direccion)}</td><td>${esc(c.ciudad)}</td>${isAdmin()?`<td>${esc(nombreRuta(c.cobradorId))}</td>`:''}<td class="num">${ps.length}</td><td class="num">${fmt(saldo)}</td>${(()=>{ const f=perfilCliente(c.id); return `<td title="${esc(f.motivo)}">${f.pill}</td><td class="num" style="color:${f.cupo===0?'var(--red)':'inherit'}">${f.cupoTxt}</td>`; })()}
    <td class="right" style="white-space:nowrap"><button class="btn sm" onclick="modalHistorialCliente('${c.id}')">Historial</button> <button class="btn sm" onclick="modalPrestamo(null,'${c.id}')">Prestar</button> <button class="btn sm" onclick="modalCliente('${c.id}')">Editar</button></td></tr>`};
  const tarjeta = c=>{const ps=DB.prestamos.filter(p=>p.clienteId===c.id);const saldo=saldoCliente(c);const tel=(c.tel1||'').replace(/[^\d+]/g,'');return `<div class="card cobro">
      <div class="who">${ava(c.nombre)}<div style="min-width:0;flex:1"><b>${esc(c.nombre)}</b><div class="muted" style="font-size:12.5px">${esc(c.direccion||c.tel1||'')}</div>${chipOtrasRutas(c)}</div></div>
      ${(()=>{ const f=perfilCliente(c.id); return `<div class="row" style="gap:8px;font-size:12.5px">${f.pill}<span class="muted">Puede prestarle:</span><b style="color:${f.cupo===0?'var(--red)':'inherit'}">${f.cupoTxt}</b></div>`; })()}
      <div class="cobro-nums"><div><span>Préstamos</span><b>${ps.length}</b></div><div><span>Saldo</span><b>${fmt(saldo)}</b></div><div><span>${isAdmin()?'Ruta':'Cédula'}</span><b style="font-size:13px">${esc(isAdmin()?nombreRuta(c.cobradorId):(c.cedula||'—'))}</b></div></div>
      <div class="row">${tel?`<a class="btn sm" href="tel:${esc(tel)}">Llamar</a>`:''}${btnComoLlegar(c)}<span class="spacer"></span>${(()=>{const act=ps.find(p=>puedeRenovar(p)); return act?`<button class="btn sm" onclick="modalRenovacion('${act.id}')">Renovar</button>`:'';})()}<button class="btn sm" onclick="modalHistorialCliente('${c.id}')">Historial</button> <button class="btn sm" onclick="modalPrestamo(null,'${c.id}')">Prestar</button><button class="btn sm" onclick="modalCliente('${c.id}')">Editar</button></div></div>`};
  const vacio = `<div class="empty">${DB.clientes.length?(soloDup?'Ningún cliente está en más de una ruta.':'Sin resultados.'):'Aún no hay clientes registrados.'}</div>`;
  return `
  <div class="head"><div><h1>${isAdmin()?'Clientes':'Mis clientes'}</h1><p class="sub">${verPorRutas() && !viewState.cob && !q && !soloDup ? `${DB.clientes.length} clientes en ${cobradores().length} ruta(s)` : `${rows.length} clientes${viewState.cob?' · '+esc(viewState.cob==='_yo'?'sin ruta':nombreRuta(viewState.cob)):''}`}</p></div>
  <div class="row">${isAdmin()?`<button class="btn" onclick="exportCSV('clientes')">Exportar a Excel</button>`:''}<button class="btn pri" onclick="modalCliente()">+ Nuevo cliente</button></div></div>
  ${nDup && !soloDup ? `<div class="banner"><b>${nDup} cliente(s) aparecen en más de una ruta</b> (misma cédula o créditos en otra ruta).<span class="spacer"></span><button class="btn sm" onclick="go('clientes',Object.assign({},viewState,{dup:1,cob:''}))">Ver cuáles</button></div>`:''}
  <div class="toolbar"><input class="input search" id="qCli" placeholder="Buscar nombre, cédula o teléfono" value="${esc(viewState.q||'')}">${filtroCobrador('clientes')}
    ${isAdmin()?`<button class="btn sm ${soloDup?'pri':''}" onclick="go('clientes',Object.assign({},viewState,{dup:${soloDup?0:1}}))">En varias rutas${nDup?` (${nDup})`:''}</button>`:''}</div>
  ${verPorRutas() && !viewState.cob && !q && !soloDup ? selectorRutas('clientes') : movil() ? (rows.length ? grupos.map(g=>`${g.id!==null?`<h2 style="margin:18px 0 8px;font-size:16px">${esc(tituloG(g))} <span class="muted" style="font-size:13px;font-weight:500">· ${g.rows.length} · ${fmt(g.rows.reduce((s,c)=>s+saldoCliente(c),0))}</span></h2>`:''}<div class="cobros-grid">${g.rows.map(tarjeta).join('')}</div>`).join('') : `<div class="card">${vacio}</div>`) : `<div class="card">
  ${rows.length? `<div class="tablewrap"><table><thead><tr><th>Nombre</th><th># Identificación</th><th>Teléfono 1</th><th>Teléfono 2</th><th>Dirección</th><th>Ciudad</th>${isAdmin()?'<th>Ruta</th>':''}<th class="num">Préstamos</th><th class="num">Saldo</th><th>Calificación</th><th class="num">Puede prestarle</th><th></th></tr></thead><tbody>
  ${grupos.map(g=>cabG(g,cols)+g.rows.map(fila).join('')).join('')}
  </tbody></table></div>` : vacio}
  </div>`}`;
};
AFTER.clientes = () => {
  const i = document.getElementById('qCli');
  i.addEventListener('input', ()=>{ viewState.q=i.value; const pos=i.selectionStart; render(); const j=document.getElementById('qCli'); j.focus(); j.setSelectionRange(pos,pos); });
};

VIEWS.salidas = () => {
  const fc = viewState.caja||'';
  const rows = [...DB.salidas].filter(x=>!fc || deCaja(x.cobradorId, fc)).sort((a,b)=>b.fecha.localeCompare(a.fecha));
  const total = rows.reduce((s,x)=>s+x.valor,0);
  const mes = todayStr().slice(0,7);
  const totalMes = rows.filter(x=>x.fecha.startsWith(mes)).reduce((s,x)=>s+x.valor,0);
  return `
  <div class="head"><div><h1>Salidas de dinero</h1><p class="sub">Gastos y retiros que se descuentan de la caja.</p></div>
  <div class="row">${cobradores().length?`<select class="input" style="width:auto" onchange="go('salidas',{caja:this.value})"><option value="">Todas las cajas</option><option value="_ofi" ${fc==='_ofi'?'selected':''}>Oficina</option>${cobradores().map(u=>`<option value="${u.id}" ${fc===u.id?'selected':''}>${esc(rutaCompleta(u))}</option>`).join('')}</select>`:''}<button class="btn" onclick="exportCSV('salidas')">Exportar a Excel</button><button class="btn pri" onclick="modalSalida()">+ Registrar salida</button></div></div>
  <div class="kpis"><div class="kpi cream"><div class="l">Total salidas</div><div class="v">${fmt(total)}</div></div><div class="kpi sky"><div class="l">Este mes</div><div class="v">${fmt(totalMes)}</div></div></div>
  <div class="card">
  ${rows.length? `<div class="tablewrap"><table><thead><tr><th>Fecha</th><th>Concepto</th>${cobradores().length?'<th>Caja</th>':''}<th class="num">Valor</th><th>Registró</th><th></th></tr></thead><tbody>
  ${rows.map(s=>`<tr><td>${fdate(s.fecha)}</td><td>${esc(s.concepto)}</td>${cobradores().length?`<td>${esc(nombreCaja(s.cobradorId))}</td>`:''}<td class="num">${fmt(s.valor)}</td><td class="muted">${esc(nombreUsuario(s.creadoPor))}</td><td class="right">${isCeo()?`<button class="btn sm" onclick="modalSalida('${s.id}')">Editar</button>`:''}</td></tr>`).join('')}
  </tbody></table></div>`:`<div class="empty">No hay salidas registradas.</div>`}
  </div>`;
};

VIEWS.calculadora = () => {
  const s = viewState.calc || {monto:200000,tasa:DB.config.tasaDefecto,meses:1};
  const monto=num(s.monto), tasa=num(s.tasa), meses=num(s.meses);
  const rows = PERIODOS.map(per=>({per,c:calcular(monto,tasa,meses,per)}));
  const nom = {DIARIO:'Diario',SEMANAL:'Semanal',QUINCENAL:'Quincenal',MENSUAL:'Mensual'};
  return `
  <div class="head"><div><h1>Calculadora</h1><p class="sub">Simula un préstamo antes de hacerlo.</p></div></div>
  <div class="card pad" style="margin-bottom:16px">
    <div class="form calc-form">
      <label class="f">Valor del préstamo<input class="input" id="cMonto" value="${esc(s.monto)}" inputmode="numeric"></label>
      <label class="f">% interés mensual<input class="input" id="cTasa" value="${esc(s.tasa)}" inputmode="decimal"></label>
      <label class="f">No. de meses<input class="input" id="cMeses" value="${esc(s.meses)}" inputmode="decimal"></label>
    </div>
    <div class="calcbox" style="margin-top:14px">
      <div><div class="l">Interés por mes</div><div class="v">${fmt(monto*tasa/100)}</div></div>
      <div><div class="l">Total a pagar</div><div class="v">${fmt(monto+monto*tasa/100*meses)}</div></div>
    </div>
  </div>
  <div class="cobros-grid">${rows.map(({per,c})=>`<div class="card cobro">
    <div class="row"><b style="font-size:16px">${nom[per]}</b><span class="spacer"></span><span class="pill p-pag">${c.cuotas} cuota${c.cuotas===1?'':'s'}</span></div>
    <div class="cobro-nums"><div><span>Valor cuota</span><b>${fmt(c.valorCuota)}</b></div><div><span>Capital</span><b>${fmt(c.capitalCuota)}</b></div><div><span>Interés</span><b>${fmt(c.interesCuota)}</b></div></div>
    <div class="row"><span class="muted" style="font-size:13px">Total ${fmt(c.valorCuota*c.cuotas)}</span><span class="spacer"></span>${isAdmin()?`<button class="btn sm" onclick="modalPrestamo(null,null,{monto:${monto},tasa:${tasa},meses:${meses},periodo:'${per}'})">Crear préstamo</button>`:''}</div>
  </div>`).join('')}</div>`;
};
AFTER.calculadora = () => {
  ['cMonto','cTasa','cMeses'].forEach(id=>{
    const i=document.getElementById(id);
    i.addEventListener('input',()=>{ viewState.calc={monto:document.getElementById('cMonto').value,tasa:document.getElementById('cTasa').value,meses:document.getElementById('cMeses').value};
      const pos=i.selectionStart; render(); const j=document.getElementById(id); j.focus(); j.setSelectionRange(pos,pos); });
  });
};

VIEWS.ajustes = () => {
  const c = DB.config;
  return `
  <div class="head"><div><h1>Ajustes y respaldo</h1><p class="sub">Configura el negocio y protege tu información.</p></div></div>
  <div class="grid2">
  <div class="card pad">
    <h2>Datos del negocio</h2>
    <div class="form">
      <label class="f full">Nombre del negocio (sale en los recibos)<input class="input" id="sNeg" value="${esc(c.negocio)}"></label>
      ${bloqueLogo()}
      <label class="f">Capital inicial<input class="input" id="sCap" value="${esc(c.capitalInicial)}" inputmode="numeric"></label>
      <label class="f">Fecha del capital inicial<input type="date" class="input" id="sFecCap" value="${esc(c.fechaCapital||'')}"></label>
      <label class="f">% interés por defecto<input class="input" id="sTasa" value="${esc(c.tasaDefecto)}"></label>
      <label class="f">El interés se cobra por defecto<select class="input" id="sModo"><option value="total" ${c.modoInteres!=='mensual'?'selected':''}>Una vez sobre el préstamo</option><option value="mensual" ${c.modoInteres==='mensual'?'selected':''}>Mensual (según la duración)</option></select></label>
      <label class="f">Cuotas por mes (diario)<input class="input" id="fD" value="${c.factores.DIARIO}"></label>
      <label class="f">Cuotas por mes (semanal)<input class="input" id="fS" value="${c.factores.SEMANAL}"></label>
      <label class="f">Cuotas por mes (quincenal)<input class="input" id="fQ" value="${c.factores.QUINCENAL}"></label>
      <label class="f">Cuotas por mes (mensual)<input class="input" id="fM" value="${c.factores.MENSUAL}"></label>
      <label class="f">Redondear cuota a múltiplos de<select class="input" id="sRed">${[0,50,100,500,1000].map(v=>`<option value="${v}" ${Number(c.redondeo)===v?'selected':''}>${v?fmt(v):'Sin redondeo'}</option>`).join('')}</select></label>
      <label class="chk full"><input type="checkbox" id="sDom" ${c.excluirDomingos?'checked':''}> Por defecto, no cobrar los domingos en préstamos diarios</label>
    </div>
    <div class="actions row" style="margin-top:16px"><button class="btn pri" onclick="guardarAjustes()">Guardar ajustes</button></div>
    <p class="muted" style="font-size:12px;margin-top:12px">Los cambios de cuotas por mes y redondeo aplican a préstamos nuevos. Los existentes conservan sus cuotas.</p>
    <hr style="border:none;border-top:1px solid var(--line);margin:18px 0">
    <h2>Aportes o retiros de capital</h2>
    <p class="muted" style="margin-top:-6px">Si metes más plata al negocio (o sacas capital), regístralo aquí.</p>
    ${DB.capital.length?`<table style="margin-bottom:10px"><tbody>${DB.capital.map(x=>`<tr><td>${fdate(x.fecha)}</td><td>${esc(x.concepto)}</td><td class="num">${fmt(x.valor)}</td><td class="right"><button class="btn sm danger" onclick="borrarCapital('${x.id}')">Borrar</button></td></tr>`).join('')}</tbody></table>`:''}
    <button class="btn" onclick="modalCapital()">+ Registrar aporte / retiro</button>
  </div>
  ${bloqueAjustesRuta()}
  ${bloqueAjustesFase2()}
  ${bloqueAjustesAvisos()}
  <div class="card pad">
    <h2>Respaldo de la información</h2>
    <p class="muted" style="margin-top:-6px">Todo queda guardado en la nube y se sincroniza con los celulares de las rutas. Igual puedes descargar una copia cuando quieras.</p>
    <div class="row" style="margin-bottom:10px">
      <button class="btn" onclick="descargarRespaldo();marcarCopia()">Descargar copia ahora (.json)</button>
      <button class="btn" onclick="document.getElementById('impFile').click()">Subir datos de la app anterior</button>
    </div>
    ${bloqueCopiaAuto()}
    <h2 style="margin-top:18px">Importar clientes y créditos desde Excel</h2>
    <p class="muted" style="margin-top:-6px">Para pasar tu cartera desde otro sistema. Descarga la plantilla, llénala en Excel y guárdala como CSV.</p>
    <div class="row" style="margin-bottom:10px">
      <button class="btn" onclick="descargarPlantilla()">Descargar plantilla</button>
      <button class="btn pri" onclick="document.getElementById('impXls').click()">Subir archivo (.csv)</button>
      <input type="file" id="impXls" accept=".csv,text/csv,text/plain" style="display:none" onchange="importarExcel(this.files[0]);this.value=''">
      <input type="file" id="impFile" accept=".json,application/json" style="display:none" onchange="importar(this.files[0])">
    </div>
    <div class="row" style="margin-bottom:10px">
      <button class="btn" onclick="exportCSV('prestamos')">Préstamos a Excel</button>
      <button class="btn" onclick="exportCSV('pagos')">Pagos a Excel</button>
      <button class="btn" onclick="exportCSV('clientes')">Clientes a Excel</button>
      <button class="btn" onclick="exportCSV('salidas')">Salidas a Excel</button>
      <button class="btn" onclick="exportCSV('movimientos')">Movimientos a Excel</button>
    </div>
  </div>
  </div>`;
};


/* ---------- movimientos de dinero (libro de caja) ---------- */
const TIPOS_MOV = {
  capital:{t:'Capital',c:'p-pag'}, aporte:{t:'Aporte',c:'p-pag'}, retiro:{t:'Retiro',c:'p-hoy'},
  prestamo:{t:'Préstamo',c:'p-mora'}, pago:{t:'Pago recibido',c:'p-ok'}, renov:{t:'Cruce renovación',c:'p-pag'}, gasto:{t:'Gasto',c:'p-hoy'}, ingreso:{t:'Ingreso extra',c:'p-ok'}
};
function primeraFecha(){
  const fs=[...DB.prestamos,...DB.pagos,...DB.salidas,...DB.capital,...DB.ingresos].map(x=>x.fecha).filter(Boolean).sort();
  return fs[0] || todayStr();
}
// momento desde el que la caja empezó en 0 (el "Ajuste de arranque" más reciente); 0 si nunca se hizo
function arranqueCaja(){
  return DB.capital.filter(x=>/^Ajuste de arranque/.test(x.concepto||'')).reduce((m,x)=>Math.max(m, (Number(x.creado)||0)+1), 0);
}
async function deshacerArranque(){
  if(!isCeo()) return;
  const aj = DB.capital.filter(x=>/^Ajuste de arranque/.test(x.concepto||''));
  if(!aj.length) return;
  if(!await confirmar(`La caja se empezó en $ 0 con un ajuste de ${fmt(aj.reduce((s,x)=>s+x.valor,0))}.\n\n¿Quitar ese ajuste? La caja vuelve a contar todo desde el inicio (y puede volver a salir negativa).`, {ok:'Quitar ajuste'})) return;
  for(const x of aj) dbDel('capital', x.id);
  render(); toast('Se quitó el arranque en 0');
}
function movimientos(){
  const L=[];
  const cap = Number(DB.config.capitalInicial)||0;
  if(cap) L.push({key:'cap0',fecha:DB.config.fechaCapital||primeraFecha(),orden:0,creado:0,tipo:'capital',concepto:'Capital inicial',detalle:'Plata con la que empezó el negocio',ent:cap,sal:0,por:(DB.users.find(u=>u.rol==='ceo')||{}).id});
  for(const x of DB.capital){
    if(x.valor>=0) L.push({key:'k'+x.id,id:x.id,fecha:x.fecha,orden:1,creado:x.creado||0,tipo:'aporte',concepto:'Aporte de capital',detalle:x.concepto,ent:x.valor,sal:0,por:x.creadoPor});
    else L.push({key:'k'+x.id,id:x.id,fecha:x.fecha,orden:4,creado:x.creado||0,tipo:'retiro',concepto:'Retiro de capital',detalle:x.concepto,ent:0,sal:-x.valor,por:x.creadoPor});
  }
  for(const p of DB.prestamos){
    if(p.importado) continue;            // los créditos importados de otro sistema no movieron la caja de Kuota
    const per={DIARIO:'diarias',SEMANAL:'semanales',QUINCENAL:'quincenales',MENSUAL:'mensuales'}[p.periodo]||'';
    L.push({key:'p'+p.id,id:p.id,fecha:p.fecha,orden:3,creado:p.creado||0,tipo:'prestamo',concepto:'Préstamo a '+nombreCliente(p.clienteId),detalle:`${fmtN(p.tasa)}% mensual, ${p.cuotas} cuotas ${per} de ${fmt(p.valorCuota)}${p.fuente==='ruta'?' · entregado por '+nombreRuta(p.cobradorId):''}`,ent:0,sal:p.monto,por:p.creadoPor});
  }
  for(const x of DB.pagos){
    const p=DB.prestamos.find(y=>y.id===x.prestamoId); if(!p || x.tipo==='importado') continue;
    const tot=p.valorCuota*p.cuotas, fr= tot>0?(tot-p.monto)/tot:0, int=x.monto*fr;
    L.push({key:'g'+x.id,id:x.id,prestamoId:p.id,fecha:x.fecha,orden:2,creado:x.creado||0,tipo:x.tipo==='renovacion'?'renov':'pago',concepto:(x.tipo==='renovacion'?'Renovación de ':'Pago de ')+nombreCliente(p.clienteId),detalle:`Capital ${fmt(x.monto-int)} + interés ${fmt(int)}${x.nota?' — '+x.nota:''}`,ent:x.monto,sal:0,interes:int,por:x.registradoPor||x.creadoPor});
  }
  for(const x of DB.salidas) L.push({key:'s'+x.id,id:x.id,fecha:x.fecha,orden:4,creado:x.creado||0,tipo:'gasto',concepto:x.concepto+(esRutaViva(x.cobradorId)?' · '+nombreRuta(x.cobradorId):''),detalle:'Salida de dinero',ent:0,sal:x.valor,por:x.creadoPor});
  for(const x of DB.movruta){
    if(x.tipo==='gasto') L.push({key:'r'+x.id,id:x.id,fecha:x.fecha,orden:4,creado:x.creado||0,tipo:'gasto',concepto:x.concepto+' · '+nombreRuta(x.cobradorId),detalle:'Gasto de la ruta'+(x.nota?' — '+x.nota:''),ent:0,sal:x.valor,por:x.creadoPor});
    else L.push({key:'r'+x.id,id:x.id,fecha:x.fecha,orden:2,creado:x.creado||0,tipo:'ingreso',concepto:x.concepto+' · '+nombreRuta(x.cobradorId),detalle:'Ingreso de la ruta'+(x.nota?' — '+x.nota:''),ent:x.valor,sal:0,por:x.creadoPor});
  }
  for(const x of DB.ingresos) L.push({key:'i'+x.id,id:x.id,fecha:x.fecha,orden:2,creado:x.creado||0,tipo:'ingreso',concepto:x.concepto+(esRutaViva(x.cobradorId)?' · '+nombreRuta(x.cobradorId):''),detalle:'Ingreso extra',ent:x.valor,sal:0,por:x.creadoPor});
  // si la caja se empezó en 0, solo se muestra lo que se metió en la app desde ese momento (lo anterior y el ajuste quedan por fuera)
  const arr = arranqueCaja();
  const M = arr ? L.filter(m=>(Number(m.creado)||0) >= arr) : L;
  if(arr) M.push({key:'arranque', fecha: ymd(new Date(arr)), orden:-1, creado: arr, tipo:'capital', concepto:'La caja empieza en $ 0',
    detalle:`Desde ${new Date(arr).toLocaleString('es-CO',{day:'numeric',month:'short',hour:'numeric',minute:'2-digit'})}: lo anterior no cuenta en la caja`, ent:0, sal:0});
  M.sort((a,b)=>a.fecha.localeCompare(b.fecha)||a.orden-b.orden||a.creado-b.creado);
  let s=0; for(const m of M){ s+=m.ent-m.sal; m.saldo=s; }
  return M;
}
function abrirMov(key){
  const m=movimientos().find(x=>x.key===key); if(!m) return;
  if(m.key==='arranque') return deshacerArranque();
  if(m.key.startsWith('r')) return modalVerMov(m);
  if(m.tipo==='prestamo') return modalDetalle(m.id);
  if(!isCeo()) return modalVerMov(m);
  if(m.tipo==='capital') return go('ajustes');
  if(m.tipo==='prestamo') return modalDetalle(m.id);
  if(m.tipo==='pago') return modalPago(null,m.id);
  if(m.tipo==='gasto') return modalSalida(m.id);
  if(m.tipo==='ingreso') return modalMovimiento('ingreso',m.id);
  return modalMovimiento(m.tipo,m.id);
}
const flecha = ent => ent
  ? '<span class="mv-ic in"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12l7 7 7-7"/></svg></span>'
  : '<span class="mv-ic out"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg></span>';
function quienHizo(m){
  return m.por ? `<div class="who" style="white-space:nowrap">${ava(nombreUsuario(m.por)).replace('class="ava"','class="ava mini"')}<div><span>${esc(nombreUsuario(m.por))}</span><div class="muted" style="font-size:11.5px">${esc(rolDe(userById(m.por)||{id:m.por}))}${m.creado?' · '+horaDe(m.creado):''}</div></div></div>` : '<span class="muted">—</span>';
}
function modalVerMov(m){
  const tp=TIPOS_MOV[m.tipo];
  openModal(`<div class="row" style="margin-bottom:14px">${flecha(m.ent>0)}<h3 style="margin:0">${esc(m.concepto)}</h3><span class="pill ${tp.c}">${tp.t}</span></div>
  <div class="detail-grid">
    <div><div class="l">Fecha</div><div class="v">${fdate(m.fecha)}</div></div>
    <div><div class="l">${m.ent?'Entrada':'Salida'}</div><div class="v" style="color:${m.ent?'var(--green)':'var(--red)'}">${fmt(m.ent||m.sal)}</div></div>
    <div><div class="l">Saldo en caja después</div><div class="v">${fmt(m.saldo)}</div></div>
  </div>
  <p class="muted">${esc(m.detalle||'')}</p>
  <div class="calcbox" style="grid-template-columns:1fr"><div><div class="l">Registrado por</div><div style="margin-top:6px">${quienHizo(m)}</div></div></div>
  <p class="muted" style="font-size:12.5px;margin-top:14px">Solo el CEO puede editar o borrar movimientos.</p>
  <div class="actions"><button class="btn" onclick="closeModal()">Cerrar</button></div>`);
}
function filaMov(m){
  const tp=TIPOS_MOV[m.tipo];
  return `<tr class="click" onclick="abrirMov('${m.key}')">
    <td style="white-space:nowrap">${fdate(m.fecha)}</td>
    <td class="mov-desc"><div class="who">${flecha(m.ent>0)}<div><b>${esc(m.concepto)}</b><div class="muted" style="font-size:12px">${esc(m.detalle||'')}</div></div></div></td>
    <td><span class="pill ${tp.c}">${tp.t}</span></td>
    <td>${quienHizo(m)}</td>
    <td class="num" style="color:var(--green)">${m.ent?'+ '+fmt(m.ent):''}</td>
    <td class="num" style="color:var(--red)">${m.sal?'− '+fmt(m.sal):''}</td>
    <td class="num"><b>${fmt(m.saldo)}</b></td></tr>`;
}
function rangoMov(r){
  const h=parseD(todayStr());
  if(r==='hoy') return [todayStr(),todayStr()];
  if(r==='semana'){ const d=new Date(h); d.setDate(d.getDate()-6); return [ymd(d),todayStr()]; }
  if(r==='mes') return [todayStr().slice(0,8)+'01',todayStr()];
  if(r==='mespasado'){ const d=new Date(h.getFullYear(),h.getMonth()-1,1), e=new Date(h.getFullYear(),h.getMonth(),0); return [ymd(d),ymd(e)]; }
  return ['',''];
}
VIEWS.movimientos = () => {
  const st = Object.assign({r:'mes',t:'todos',q:'',desde:'',hasta:''}, viewState);
  let [desde,hasta] = st.r==='custom' ? [st.desde,st.hasta] : rangoMov(st.r);
  const all = movimientos();
  const enRango = all.filter(m=>(!desde||m.fecha>=desde)&&(!hasta||m.fecha<=hasta));
  const antes = desde ? all.filter(m=>m.fecha<desde) : [];
  const saldoIni = antes.length ? antes[antes.length-1].saldo : 0;
  const ent = enRango.reduce((s,m)=>s+m.ent,0), sal = enRango.reduce((s,m)=>s+m.sal,0);
  const sum = t => enRango.filter(m=>m.tipo===t).reduce((s,m)=>s+m.ent+m.sal,0);
  const intereses = enRango.filter(m=>m.tipo==='pago').reduce((s,m)=>s+m.interes,0);
  let rows = enRango;
  if(st.t==='entradas') rows=rows.filter(m=>m.ent>0);
  else if(st.t==='salidas') rows=rows.filter(m=>m.sal>0);
  else if(st.t!=='todos') rows=rows.filter(m=>m.tipo===st.t || (st.t==='capital' && (m.tipo==='aporte'||m.tipo==='retiro')));
  const q=(st.q||'').toLowerCase();
  if(q) rows=rows.filter(m=>(m.concepto+' '+m.detalle).toLowerCase().includes(q));
  rows=[...rows].reverse();
  const S = o=>JSON.stringify(Object.assign({},st,o)).replace(/"/g,'&quot;');
  const rb=(k,t)=>`<button class="btn sm ${st.r===k?'pri':''}" onclick="go('movimientos',${S({r:k})})">${t}</button>`;
  const tb=(k,t)=>`<option value="${k}" ${st.t===k?'selected':''}>${t}</option>`;
  const nombreRango = {hoy:'hoy',semana:'los últimos 7 días',mes:'este mes',mespasado:'el mes pasado',todo:'todo el tiempo',custom:'el periodo elegido'}[st.r];
  return `
  <div class="head"><div><h1>Movimientos</h1><p class="sub">Todo lo que entra y sale de la caja: préstamos, pagos, gastos y capital.</p></div>
  <div class="row"><button class="btn" onclick="exportCSV('movimientos')">Exportar a Excel</button><button class="btn" onclick="modalMovimiento('ingreso')">+ Ingreso</button><button class="btn" onclick="modalMovimiento('gasto')">+ Egreso</button><button class="btn pri" onclick="modalMovimiento()">+ Registrar movimiento</button></div></div>
  <div class="toolbar">
    ${rb('hoy','Hoy')}${rb('semana','7 días')}${rb('mes','Este mes')}${rb('mespasado','Mes pasado')}${rb('todo','Todo')}
    <input type="date" class="input" style="width:auto" value="${desde}" onchange="go('movimientos',Object.assign(${S({r:'custom'})},{desde:this.value,hasta:'${hasta}'}))" title="Desde">
    <input type="date" class="input" style="width:auto" value="${hasta}" onchange="go('movimientos',Object.assign(${S({r:'custom'})},{desde:'${desde}',hasta:this.value}))" title="Hasta">
  </div>
  <div class="kpis">
    <div class="kpi card"><div class="l">Saldo al empezar</div><div class="v">${fmt(saldoIni)}</div><div class="n">${desde?'Antes del '+fdate(desde):'Inicio del negocio'}</div></div>
    <div class="kpi hl"><div class="l">Entradas</div><div class="v">+ ${fmt(ent)}</div><div class="n">${enRango.filter(m=>m.ent>0).length} movimientos</div></div>
    <div class="kpi cream"><div class="l">Salidas</div><div class="v">− ${fmt(sal)}</div><div class="n">${enRango.filter(m=>m.sal>0).length} movimientos</div></div>
    <div class="kpi sky"><div class="l">Saldo al final</div><div class="v">${fmt(saldoIni+ent-sal)}</div><div class="n">${ent-sal>=0?'Subió':'Bajó'} ${fmt(Math.abs(ent-sal))} en ${nombreRango}</div></div>
  </div>
  <div class="card pad" style="margin-bottom:16px">
    <div class="detail-grid" style="margin:0">
      <div><div class="l">Cobrado en pagos</div><div class="v" style="color:var(--green)">${fmt(sum('pago'))}</div></div>
      <div><div class="l">De eso, intereses</div><div class="v">${fmt(intereses)}</div></div>
      <div><div class="l">Prestado</div><div class="v" style="color:var(--red)">${fmt(sum('prestamo'))}</div></div>
      <div><div class="l">Gastos</div><div class="v">${fmt(sum('gasto'))}</div></div>
      <div><div class="l">Ingresos extra</div><div class="v">${fmt(sum('ingreso'))}</div></div>
      <div><div class="l">Capital (inicial + aportes − retiros)</div><div class="v">${fmt(sum('aporte')+sum('capital')-sum('retiro'))}</div></div>
    </div>
  </div>
  <div class="toolbar">
    <input class="input search" id="qMov" placeholder="Buscar cliente o concepto" value="${esc(st.q)}">
    <select class="input" style="width:auto" onchange="go('movimientos',Object.assign(${S({})},{t:this.value}))">
      ${tb('todos','Todos los movimientos')}${tb('entradas','Solo entradas')}${tb('salidas','Solo salidas')}${tb('prestamo','Préstamos')}${tb('pago','Pagos recibidos')}${tb('gasto','Gastos')}${tb('ingreso','Ingresos extra')}${tb('capital','Capital')}
    </select>
    <span class="muted" style="margin-left:auto;font-size:13px">${rows.length} movimiento${rows.length===1?'':'s'}</span>
  </div>
  <div class="card">
  ${rows.length?`<div class="tablewrap"><table><thead><tr><th>Fecha</th><th>Movimiento</th><th>Tipo</th><th>Registró</th><th class="num">Entrada</th><th class="num">Salida</th><th class="num">Saldo en caja</th></tr></thead><tbody>
  ${rows.map(filaMov).join('')}</tbody></table></div>`:`<div class="empty">No hay movimientos en ${nombreRango}. Cuando prestes, cobres o registres un gasto aparecerá aquí.</div>`}
  </div>`;
};
AFTER.movimientos = () => {
  const i=document.getElementById('qMov');
  i.addEventListener('input',()=>{ viewState=Object.assign({r:'mes',t:'todos'},viewState,{q:i.value}); const pos=i.selectionStart; render(); const j=document.getElementById('qMov'); j.focus(); j.setSelectionRange(pos,pos); });
};

function modalMovimiento(tipo='ingreso', id){
  let rec=null;
  if(id){ rec = tipo==='ingreso' ? DB.ingresos.find(x=>x.id===id) : DB.capital.find(x=>x.id===id); }
  const opts=[['ingreso','Ingreso extra (entra plata)'],['gasto','Gasto (sale plata)'],...(isCeo()?[['aporte','Aporte de capital (entra plata)'],['retiro','Retiro de capital (sale plata)']]:[]),['prestamo','Nuevo préstamo'],['pago','Pago de un cliente']];
  openModal(`<h3>${id?'Editar movimiento':'Registrar movimiento'}</h3>
  <div class="form">
    <label class="f full">Tipo de movimiento<select class="input" id="mvTip" ${id?'disabled':''}>${opts.map(([k,t])=>`<option value="${k}" ${k===tipo?'selected':''}>${t}</option>`).join('')}</select></label>
    <label class="f">Fecha<input type="date" class="input" id="mvFec" value="${rec?rec.fecha:todayStr()}"></label>
    <label class="f">Valor<input class="input" id="mvVal" inputmode="numeric" value="${rec?fmtIn(Math.abs(rec.valor)):''}"></label>
    <label class="f full">Concepto<input class="input" id="mvCon" value="${esc(rec?rec.concepto:'')}" placeholder="Ej: multa por mora, aporte de socio, papelería"></label>
    ${cobradores().length?`<div class="full" id="mvCajaW" style="display:${tipo==='ingreso'||tipo==='gasto'?'':'none'}">${selectCaja('mvCaja', rec ? rec.cobradorId : cajaPorDefecto())}</div>`:''}
  </div>
  <div class="actions">${id?`<button class="btn danger" style="margin-right:auto" id="mvDel">Borrar</button>`:''}<button class="btn" onclick="closeModal()">Cancelar</button><button class="btn pri" id="mvSave">Guardar</button></div>`);
  const sel=document.getElementById('mvTip');
  sel.addEventListener('change',()=>{
    const cw=document.getElementById('mvCajaW'); if(cw) cw.style.display = sel.value==='ingreso'||sel.value==='gasto' ? '' : 'none';
    if(sel.value==='prestamo') return modalPrestamo();
    if(sel.value==='pago') return modalPago();
  });
  const val=document.getElementById('mvVal'); val.addEventListener('blur',()=>{ const n=num(val.value); if(n) val.value=fmtIn(n); });
  if(id) document.getElementById('mvDel').onclick=async ()=>{
    if(!(await confirmar('¿Borrar este movimiento?',{peligro:true,ok:'Borrar'}))) return;
    dbDel(tipo==='ingreso'?'ingresos':'capital', id);
    closeModal(); render(); toast('Movimiento borrado');
  };
  document.getElementById('mvSave').onclick=()=>{
    const t=sel.value, v=num(val.value), f=document.getElementById('mvFec').value||todayStr(), c=document.getElementById('mvCon').value.trim();
    if(v<=0) return toast('Escribe el valor');
    const cj=document.getElementById('mvCaja'), caja = cj ? {cobradorId:cj.value} : {};
    if(t==='gasto'){ if(!c) return toast('Escribe el concepto'); dbAdd('salidas',{fecha:f,concepto:c,valor:v,...caja}); }
    else if(t==='ingreso'){ if(!c) return toast('Escribe el concepto');
      if(rec) dbUpd('ingresos',rec.id,{fecha:f,concepto:c,valor:v,...caja}); else dbAdd('ingresos',{fecha:f,concepto:c,valor:v,...caja}); }
    else { const sign=t==='aporte'?1:-1; const data={fecha:f,concepto:c||(sign>0?'Aporte':'Retiro'),valor:v*sign};
      if(rec) dbUpd('capital',rec.id,data); else dbAdd('capital',data); }
    closeModal(); render(); toast('Movimiento guardado');
  };
}

/* ---------- modales ---------- */
const BTN_CERRAR = '<button type="button" class="modal-x" onclick="closeModal()" aria-label="Cerrar" title="Cerrar"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg></button>';
const conCerrar = html => /closeModal\(\)"[^>]*>\s*✕/.test(html) ? html : BTN_CERRAR + html;   // toda ventana trae su flecha para cerrar
function openModal(html, wide){
  const root=document.getElementById('modalRoot');
  root.innerHTML = `<div class="modal-bg" id="mbg"><div class="card modal ${wide?'wide':''}">${conCerrar(html)}</div></div>`;
  document.getElementById('mbg').addEventListener('mousedown',e=>{ if(e.target.id==='mbg') closeModal(); });
  const f = root.querySelector('input:not([type=hidden]):not([type=checkbox]),select'); if(f) setTimeout(()=>{ if(!root.contains(document.activeElement)) f.focus(); },30);
}
function closeModal(){ document.getElementById('modalRoot').innerHTML=''; }
document.addEventListener('keydown',e=>{ if(e.key==='Escape') closeModal(); });

function clienteOptions(sel){
  return `<option value="">— Selecciona —</option>`+[...DB.clientes].sort((a,b)=>a.nombre.localeCompare(b.nombre)).map(c=>`<option value="${c.id}" ${c.id===sel?'selected':''}>${esc(c.nombre)}${c.cedula?' · '+esc(c.cedula):''}</option>`).join('')+`<option value="__new">+ Crear cliente nuevo…</option>`;
}

function modalCliente(id, onSaved){
  if(!id && !isAdmin() && rutaBloqueada()) return;   // clientes nuevos solo con la ruta abierta
  const c = id? clienteById(id) : {nombre:'',cedula:'',tel1:'',tel2:'',direccion:'',ciudad:'',obs:'',cobradorId:''};
  const cobSel = isAdmin() ? `<label class="f full">Ruta<select class="input" id="mCob"><option value="">Sin ruta (lo manejo yo)</option>${cobradores().map(u=>`<option value="${u.id}" ${u.id===c.cobradorId?'selected':''}>${esc(rutaCompleta(u))}</option>`).join('')}</select></label>` : '';
  openModal(`<h3>${id?'Editar cliente':'Nuevo cliente'}</h3>
  <div class="form">
    <label class="f full">Nombre completo *<input class="input" id="mNom" value="${esc(c.nombre)}"></label>
    <label class="f"># de identificación<input class="input" id="mCed" value="${esc(c.cedula)}"></label>
    <label class="f">Ciudad<input class="input" id="mCiu" value="${esc(c.ciudad)}"></label>
    <label class="f">Teléfono 1<input class="input" id="mT1" value="${esc(c.tel1)}"></label>
    <label class="f">Teléfono 2<input class="input" id="mT2" value="${esc(c.tel2)}"></label>
    <label class="f full">Correo (para recibos y avisos)<input class="input" id="mMail" type="email" value="${esc(c.email||'')}" placeholder="Opcional"></label>
    <label class="f full">Dirección<input class="input" id="mDir" value="${esc(c.direccion)}"></label>
    <label class="f full">Observaciones<textarea class="input" id="mObs" rows="2">${esc(c.obs)}</textarea></label>
    ${bloqueUbicacionCliente(c)}
    ${cobSel}
  </div>
  <div class="actions">${id&&isCeo()?`<button class="btn danger" style="margin-right:auto" onclick="borrarCliente('${id}')">Borrar</button>`:''}<button class="btn" onclick="closeModal()">Cancelar</button><button class="btn pri" id="mSave">Guardar</button></div>`);
  document.getElementById('mSave').onclick = async ()=>{
    const v = k=>document.getElementById(k).value.trim();
    if(!v('mNom')) return toast('Escribe el nombre del cliente');
    if(isAdmin()){
      const k = cedNorm({cedula:v('mCed')}), destino = document.getElementById('mCob').value;
      const otros = k ? DB.clientes.filter(x=>x.id!==id && cedNorm(x)===k && (x.cobradorId||'')!==destino) : [];
      if(otros.length && !await confirmar(`Ojo: la cédula ${v('mCed')} ya está registrada en ${otros.map(x=>`${nombreRuta(x.cobradorId)||'la oficina'} (${x.nombre})`).join(', ')}.\n\nSi lo guardas, este cliente quedará en dos rutas. ¿Guardar igual?`, {ok:'Guardar igual'})) return;
    }
    const data = Object.assign({nombre:v('mNom'),cedula:v('mCed'),tel1:v('mT1'),tel2:v('mT2'),email:v('mMail').toLowerCase().slice(0,120),direccion:v('mDir'),ciudad:v('mCiu'),obs:v('mObs')}, cambiosUbicCliente());
    let cid=id;
    const cob = isAdmin() ? document.getElementById('mCob').value : ME.uid;
    if(id){
      if(isAdmin() && cob!==(c.cobradorId||'')){ data.cobradorId=cob; reasignarCliente(id, cob); }
      dbUpd('clientes',id,data);
    } else cid = dbAdd('clientes',{...data, cobradorId:cob});
    closeModal(); toast('Cliente guardado');
    if(onSaved) onSaved(cid); else render();
  };
}
async function borrarCliente(id){
  if(DB.prestamos.some(p=>p.clienteId===id)) return toast('Este cliente tiene préstamos; bórralos primero');
  if(!await confirmar('¿Borrar este cliente?')) return;
  dbDel('clientes',id); closeModal(); render();
}
function reasignarCliente(clienteId, cob){
  const ops=[];
  for(const p of DB.prestamos.filter(x=>x.clienteId===clienteId)){
    p.cobradorId=cob; ops.push({col:'prestamos',id:p.id,data:{cobradorId:cob},merge:true});
    for(const x of DB.pagos.filter(y=>y.prestamoId===p.id)){ x.cobradorId=cob; ops.push({col:'pagos',id:x.id,data:{cobradorId:cob},merge:true}); }
  }
  if(ops.length) S.batchSet(ops).catch(falloNube);
}

/* ---------- historial del cliente: cómo pagó cada crédito ----------
   Para cada cuota vencida se mira el día en que quedó cubierta con los pagos: a tiempo, tarde (cuántos días) o todavía sin pagar. */
function comportamientoPrestamo(p){
  const e = estadoPrestamo(p), vc = Number(p.valorCuota)||0, hoy = todayStr();
  const asig = asignarPagos(p, e), ok = k => vc>0 && asig[k].pag >= vc - 0.5;   // lo importado sin fecha se toma como pagado a tiempo
  let vencidas=0, aTiempo=0, tarde=0, sinPagar=0, maxAtraso=0, sumaAtraso=0, puntual=0;   // puntual = pagada hasta 2 días tarde
  e.cron.forEach((c,k)=>{
    if(c.fecha > hoy || (c.fecha===hoy && !ok(k))) return; vencidas++;   // la de hoy sin pagar todavía no cuenta: tiene el día para pagar
    if(ok(k)){ const f = asig[k].fecha; const d = f ? diasEntre(c.fecha, f) : 0;
      if(d<=0) aTiempo++; else { tarde++; sumaAtraso+=d; maxAtraso=Math.max(maxAtraso,d); } if(d<=2) puntual++; }
    else { sinPagar++; const d = diasEntre(c.fecha, hoy); maxAtraso=Math.max(maxAtraso,d); }
  });
  const noPago = DB.visitas.filter(v=>v.prestamoId===p.id && v.resultado!=='dominical').length;
  const pct = vencidas ? Math.round(aTiempo/vencidas*100) : 100;
  return { e, vencidas, aTiempo, puntual, tarde, sinPagar, maxAtraso, promAtraso: tarde ? Math.round(sumaAtraso/tarde*10)/10 : 0, noPago, pct };
}
function calificacion(pct, maxAtraso, castigado){
  if(castigado) return '<span class="pill p-mora">Castigado</span>';
  if(pct>=90 && maxAtraso<=5) return '<span class="pill p-ok">Buen pagador</span>';
  if(pct>=60 && maxAtraso<=10) return '<span class="pill p-hoy">Regular</span>';
  return '<span class="pill p-mora">Mal pagador</span>';
}
// todos los créditos del cliente (y de otras fichas con su misma cédula)
function creditosDelCliente(clienteId){
  const c = clienteById(clienteId); const ced = c ? cedNorm(c) : '';
  const ids = new Set([clienteId, ...(ced ? DB.clientes.filter(x=>cedNorm(x)===ced).map(x=>x.id) : [])]);
  return DB.prestamos.filter(p=>ids.has(p.clienteId)).sort((a,b)=>b.fecha.localeCompare(a.fecha));
}
/* ---------- perfil del cliente: buen o mal pagador, capacidad de pago y cuánto se le puede volver a prestar ----------
   Puntual = cuota pagada a tiempo o máximo 2 días tarde.
   Bueno (90% o más de cuotas puntuales y nunca más de 5 días tarde): hasta 1,5 veces su crédito más grande.
   Regular (60% o más puntuales y nunca más de 10 días tarde): lo mismo de su último crédito.
   Malo: la mitad de su último crédito. Castigado o con mora de más de 15 días ahora: no prestarle. */
const redondeoCupo = v => v>=100000 ? Math.floor(v/10000)*10000 : Math.floor(v/1000)*1000;
const PERIODO_TXT = {DIARIO:'diaria', SEMANAL:'semanal', QUINCENAL:'quincenal', MENSUAL:'mensual'};
function perfilCliente(clienteId, excluirId){
  const ps = creditosDelCliente(clienteId).filter(p=>p.id!==excluirId);
  const cs = ps.map(p=>({p, k:comportamientoPrestamo(p)}));
  const venc = cs.reduce((s,x)=>s+x.k.vencidas,0), at = cs.reduce((s,x)=>s+x.k.puntual,0);
  const pct = venc ? Math.round(at/venc*100) : 100, peor = Math.max(0,...cs.map(x=>x.k.maxAtraso));
  const activos = cs.filter(x=>x.k.e.estado!=='Pagado' && x.k.e.estado!=='Castigado');
  const moraAhora = Math.max(0, ...activos.map(x=>x.k.e.estado==='En mora' ? (x.k.e.diasMora||1) : 0));
  const saldoActivo = activos.reduce((s,x)=>s+x.k.e.saldo,0);
  const ultimo = cs[0] ? cs[0].p.monto : 0, mayor = Math.max(0, ...cs.map(x=>x.p.monto));
  // capacidad de pago: la cuota más alta que ha pagado bien (al menos 2 cuotas vencidas y 90% a tiempo)
  const bien = cs.filter(x=>x.k.vencidas>=2 && x.k.puntual/x.k.vencidas>=0.9).sort((a,b)=>b.p.valorCuota-a.p.valorCuota)[0];
  const capacidad = bien ? `Ha pagado bien cuotas de ${fmt(bien.p.valorCuota)} (${PERIODO_TXT[bien.p.periodo]||bien.p.periodo.toLowerCase()})` : '';
  let nivel, cupo, motivo;
  if(!cs.length){ nivel='nuevo'; cupo=null; motivo='Cliente nuevo: no tiene historial de pagos.'; }
  else if(cs.some(x=>x.k.e.estado==='Castigado')){ nivel='castigado'; cupo=0; motivo='Tiene un crédito castigado.'; }
  else if(!venc){ nivel='nuevo'; cupo=null; motivo='Todavía no se le ha vencido ninguna cuota: no hay cómo calificarlo.'; }
  else if(pct>=90 && peor<=5){ nivel='bueno'; cupo=redondeoCupo(mayor*1.5); motivo=`Paga puntual el ${pct}% de sus cuotas y nunca se ha atrasado más de ${peor} día(s).`; }
  else if(pct>=60 && peor<=10){ nivel='regular'; cupo=redondeoCupo(ultimo); motivo=`Paga puntual el ${pct}% de sus cuotas; su peor atraso fue de ${peor} día(s).`; }
  else { nivel='malo'; cupo=redondeoCupo(ultimo*0.5); motivo=`Solo paga puntual el ${pct}% de sus cuotas; su peor atraso fue de ${peor} día(s).`; }
  if(moraAhora>15 && cupo){ cupo=0; motivo += ` Ahora está en mora hace ${moraAhora} días: que se ponga al día antes de prestarle.`; }
  const pill = {nuevo:'<span class="pill">Cliente nuevo</span>', bueno:'<span class="pill p-ok">Buen cliente</span>', regular:'<span class="pill p-hoy">Cliente regular</span>',
    malo:'<span class="pill p-mora">Mal cliente</span>', castigado:'<span class="pill p-mora">Castigado</span>'}[nivel];
  const cupoTxt = cupo===null ? 'Sin historial' : cupo>0 ? fmt(cupo) : 'No prestarle';
  return { nivel, pill, cupo, cupoTxt, motivo, capacidad, pct, peor, creditos:cs.length, saldoActivo, moraAhora,
    entregaRenov: cupo>0 && saldoActivo>0 ? Math.max(0, cupo - saldoActivo) : null };
}
function htmlPerfilCliente(clienteId, excluirId){
  const f = perfilCliente(clienteId, excluirId);
  return `<div class="calcbox" style="margin-top:8px">
    <div><div class="l">Calificación</div><div class="v" style="font-size:15px">${f.pill}</div></div>
    <div><div class="l">Se le puede prestar hasta</div><div class="v" style="color:${f.cupo===0?'var(--red)':'inherit'}">${f.cupoTxt}</div>${f.entregaRenov!==null?`<div class="muted" style="font-size:11.5px">Renovando, le entregaría ${fmt(f.entregaRenov)}</div>`:''}</div>
    ${f.capacidad?`<div style="grid-column:span 2"><div class="l">Capacidad de pago</div><div style="font-size:13.5px;font-weight:600">${f.capacidad}</div></div>`:''}
    <div style="grid-column:1/-1;font-size:12.5px" class="muted">${f.motivo}</div></div>`;
}
function htmlHistorialCliente(clienteId, excluirId, detalle){
  const ps = creditosDelCliente(clienteId).filter(p=>p.id!==excluirId);
  if(!ps.length) return `<div class="muted" style="font-size:13px">Primer crédito de este cliente: no tiene historial.</div>`;
  const cs = ps.map(p=>({p, k:comportamientoPrestamo(p)}));
  const venc = cs.reduce((s,x)=>s+x.k.vencidas,0), at = cs.reduce((s,x)=>s+x.k.aTiempo,0);
  const pct = venc ? Math.round(at/venc*100) : 100, peor = Math.max(0,...cs.map(x=>x.k.maxAtraso)), noPago = cs.reduce((s,x)=>s+x.k.noPago,0);
  const activos = cs.filter(x=>x.k.e.estado!=='Pagado' && x.k.e.estado!=='Castigado');
  const resumen = `<div class="row" style="gap:8px;align-items:center">
    <span style="font-size:13px"><b>${ps.length}</b> crédito(s) antes · <b>${pct}%</b> de cuotas a tiempo · peor atraso <b>${peor}</b> día(s) · ${noPago} visita(s) sin pago</span></div>
    ${activos.length?`<div class="banner" style="margin:8px 0 0">Tiene ${activos.length} crédito(s) activo(s) con saldo de ${fmt(activos.reduce((s,x)=>s+x.k.e.saldo,0))}${activos.some(x=>x.k.e.estado==='En mora')?' y está en mora':''}.</div>`:''}`;
  if(!detalle) return resumen + htmlPerfilCliente(clienteId, excluirId);
  return resumen + htmlPerfilCliente(clienteId, excluirId) + `<div class="tablewrap" style="margin-top:10px"><table><thead><tr><th>Crédito</th><th>Estado</th><th class="num">Cuotas a tiempo</th><th class="num">Tarde</th><th class="num">Peor atraso</th><th class="num">No pagó</th><th>Calificación</th></tr></thead><tbody>
    ${cs.map(({p,k})=>`<tr class="click" onclick="closeModal();modalDetalle('${p.id}')"><td><b>${fmt(p.monto)}</b><div class="muted" style="font-size:12px">${fdate(p.fecha)} · ${p.cuotas} ${p.periodo.toLowerCase()}${p.renovacionDe?' · renovación':''}${p.cobradorId?' · '+esc(nombreRuta(p.cobradorId)):''}</div></td>
      <td>${pill(k.e)}<div class="muted" style="font-size:12px">${k.e.cuotasPagadas}/${p.cuotas} pagadas</div></td>
      <td class="num">${k.aTiempo} de ${k.vencidas}${k.vencidas?` <span class="muted">(${k.pct}%)</span>`:''}</td><td class="num">${k.tarde}${k.tarde?` <span class="muted">· prom. ${k.promAtraso} d</span>`:''}</td>
      <td class="num" style="color:${k.maxAtraso>3?'var(--red)':'inherit'}">${k.maxAtraso} d</td><td class="num">${k.noPago}</td><td>${k.vencidas?calificacion(Math.round(k.puntual/k.vencidas*100), k.maxAtraso, k.e.estado==='Castigado'):'<span class="pill">Sin cuotas vencidas</span>'}</td></tr>`).join('')}
  </tbody></table></div>`;
}
function modalHistorialCliente(clienteId){
  const c = clienteById(clienteId)||{};
  openModal(`<div class="row" style="margin-bottom:6px">${ava(c.nombre)}<h3 style="margin:0">Historial de ${esc(c.nombre||'')}</h3><span class="spacer"></span><button class="btn sm ghost" onclick="closeModal()">✕</button></div>
  <p class="muted" style="margin:0 0 12px">Cómo pagó cada crédito. Toca uno para ver sus pagos.</p>
  ${htmlHistorialCliente(clienteId, null, true)}
  <div class="actions"><button class="btn" onclick="closeModal()">Cerrar</button>${(isAdmin()||!miRutaCerrada())?`<button class="btn pri" onclick="modalPrestamo(null,'${clienteId}')">Hacerle un crédito</button>`:''}</div>`, true);
}
function modalPrestamo(id, clienteId, preset){
  if(!id && !isAdmin() && rutaBloqueada()) return;     // la ruta presta solo con el día abierto
  const p = id ? DB.prestamos.find(x=>x.id===id) : Object.assign({clienteId:clienteId||'',fecha:todayStr(),monto:'',tasa:DB.config.tasaDefecto,meses:1,periodo:'DIARIO',excluirDomingos:DB.config.excluirDomingos,nota:''}, preset||{});
  const tienePagos = id && pagosDe(id).length>0;
  if(!(preset && preset._fotos)) FOTOS_TMP = {};
  openModal(`<h3>${id?'Editar préstamo':'Nuevo préstamo'}</h3>
  <div class="form">
    <label class="f full">Deudor *<select class="input" id="pCli">${clienteOptions(p.clienteId)}</select></label>
    <div class="banner full" id="pDup" style="display:none;margin:0"></div>
    <div class="full" id="pHistW" style="display:none;background:var(--panel-2);border-radius:var(--r-md);padding:12px 14px"><div class="row" style="margin-bottom:6px"><b>Historial del cliente</b><span class="spacer"></span><button type="button" class="btn sm ghost" id="pHistBtn">Ver cada crédito</button></div><div id="pHist"></div></div>
    <label class="f full" id="pFueW" style="display:none">¿De dónde sale la plata?<select class="input" id="pFue"><option value="ruta" ${p.fuente!=='oficina'?'selected':''}>De la caja de la ruta (la entrega el cobrador)</option><option value="oficina" ${p.fuente==='oficina'?'selected':''}>De la oficina</option></select></label>
    <label class="f">Fecha del préstamo<input type="date" class="input" id="pFec" value="${esc(isAdmin()?p.fecha:todayStr())}" max="${todayStr()}" ${isAdmin()?'':(id?'disabled':`min="${ymd(new Date(parseD(todayStr()).getTime()-DIAS_CREDITO_ATRAS*864e5))}"`)}></label>
    ${!isAdmin()&&!id?`<p class="muted full" style="margin:-6px 0 0;font-size:12.5px">Si se te olvidó registrar un crédito, pon la fecha real (hasta ${DIAS_CREDITO_ATRAS} días atrás). La plata se descuenta de tu cuadre de hoy.</p>`:''}
    <label class="f">Valor del préstamo *<input class="input" id="pMon" value="${p.monto?fmtIn(p.monto):''}" inputmode="numeric" placeholder="Ej: 500.000"></label>
    <label class="f">Forma de pago<select class="input" id="pPer">${PERIODOS.map(x=>`<option ${x===p.periodo?'selected':''}>${x}</option>`).join('')}</select></label>
    <div class="f full" id="pDiaW" style="margin:0"><div class="row" style="gap:12px;align-items:flex-end;flex-wrap:wrap">
      <label class="f" id="pDiaL" style="flex:1;min-width:150px">Día de pago<select class="input" id="pDia"></select></label>
      <label class="f" style="flex:1;min-width:170px">Primera cuota<input type="date" class="input" id="pPri"></label></div>
      <div class="muted" id="pPriTxt" style="font-size:12px;margin-top:4px"></div></div>
    <label class="f"><span id="pCuoL">Número de cuotas</span><input class="input" id="pCuo" value="${esc(p.cuotas || Math.max(1,Math.round((Number(p.meses)||1)*(DB.config.factores[p.periodo]||1))))}" inputmode="numeric"></label>
    <label class="f">% de interés<input class="input" id="pTas" value="${esc(p.tasa)}" inputmode="decimal"></label>
    <label class="f">¿Cómo se cobra el interés?<select class="input" id="pMod"><option value="total" ${modoDe(p)==='total'?'selected':''}>Una vez sobre el préstamo</option><option value="mensual" ${modoDe(p)==='mensual'?'selected':''}>Mensual (según la duración)</option></select></label>
    <label class="chk" style="align-self:end;padding-bottom:8px"><input type="checkbox" id="pDom" ${p.excluirDomingos?'checked':''}> No cobrar domingos (diario)</label>
    <div class="f full" style="display:block"><span style="display:block">Días que no se le cobra (dominical por pico y placa)</span>
      <div class="row" style="gap:12px;margin-top:4px">${[1,2,3,4,5,6].map(d=>`<label class="chk"><input type="checkbox" class="pNoC" value="${d}" ${noCobroDe(p).has(d)?'checked':''}> ${DIAS_SEM[d].charAt(0).toUpperCase()+DIAS_SEM[d].slice(1,3)}</label>`).join('')}</div>
      <div class="muted" style="font-size:12px;margin-top:2px">Ej.: a los que trabajan con carro (Uber), su día de pico y placa. Ese día no se cobra ni genera mora: la cuota pasa al día siguiente.</div></div>
    <label class="f full">Nota<input class="input" id="pNot" value="${esc(p.nota||'')}" placeholder="Opcional: fiador, garantía, etc."></label>
    ${id?'':`<label class="f">Seguro del crédito (opcional)<input class="input" id="pSeg" inputmode="decimal" placeholder="${Number(DB.config.seguroPct)?fmtN(DB.config.seguroPct)+'% del valor':'0'}"></label>`}
    ${id?'':bloqueFotos()}
  </div>
  <div class="calcbox" id="pCalc" style="margin-top:16px"></div>
  ${tienePagos?'<p class="muted" style="font-size:12px">Este préstamo ya tiene pagos; si cambias valores, el saldo se recalcula con los pagos existentes.</p>':''}
  <div class="actions">${id?`<button class="btn danger" style="margin-right:auto" onclick="borrarPrestamo('${id}')">Borrar préstamo</button>`:''}<button class="btn" onclick="closeModal()">Cancelar</button><button class="btn pri" id="pSave">${id?'Guardar cambios':'Crear préstamo'}</button></div>`);
  const upd = ()=>{
    const c = calcularCuotas(num(g('pMon')),num(g('pTas')),num(g('pCuo')),g('pPer'),g('pMod'));
    const u = UNIDAD_CUOTA[g('pPer')]||['cuota','cuotas'];
    document.getElementById('pCuoL').textContent = `Número de cuotas (${u[1]})`;
    document.getElementById('pCalc').innerHTML = `
      <div><div class="l">Cuotas</div><div class="v">${c.cuotas} ${c.cuotas===1?u[0]:u[1]}</div></div>
      <div><div class="l">Valor cuota</div><div class="v">${fmt(c.valorCuota)}</div></div>
      <div><div class="l">Interés total</div><div class="v">${fmt(c.interesTotal)}</div></div>
      <div><div class="l">Capital x cuota</div><div class="v">${fmt(c.capitalCuota)}</div></div>
      <div><div class="l">Interés x cuota</div><div class="v">${fmt(c.interesCuota)}</div></div>
      <div><div class="l">Total a pagar</div><div class="v">${fmt(c.valorCuota*c.cuotas)}</div></div>`;
  };
  const g = k=>document.getElementById(k).value;
  /* primera cuota: sale sola (fecha del préstamo + un periodo) y se puede cambiar. En semanal, el día de la semana la mueve */
  const $pri = document.getElementById('pPri'), $dia = document.getElementById('pDia');
  const priAuto = ()=>ymd(addPeriodo(parseD(g('pFec')||todayStr()), g('pPer'), document.getElementById('pDom').checked));
  const verPri = ()=>{
    const f = g('pFec')||todayStr(), sem = g('pPer')==='SEMANAL', pr = $pri.value;
    $pri.min = ymd(new Date(parseD(f).getTime()+864e5));
    document.getElementById('pDiaL').style.display = sem ? '' : 'none';
    if(sem && pr) $dia.value = String(parseD(pr).getDay());
    const cada = {DIARIO:'cada día', SEMANAL:'cada semana', QUINCENAL:'cada 15 días', MENSUAL:'cada mes'}[g('pPer')]||'';
    document.getElementById('pPriTxt').innerHTML = pr ? (pr<=f ? '<span style="color:var(--red)">La primera cuota debe ser después de la fecha del préstamo.</span>'
      : `Primera cuota el <b>${diaSem(pr)} ${fdate(pr)}</b> (${diasEntre(f,pr)} día${diasEntre(f,pr)>1?'s':''} después del préstamo) y luego ${cada}${sem?`: paga <b>${losDias(parseD(pr).getDay())}</b>`:''}.${pr!==priAuto()?' <a href="#" id="pPriAuto">Volver a la automática</a>':''}`) : '';
    const a = document.getElementById('pPriAuto'); if(a) a.onclick = e=>{ e.preventDefault(); $pri.value = priAuto(); verPri(); };
  };
  $dia.innerHTML = opcionesDiaSemana(0);
  $pri.value = id ? primeraDe(p) : priAuto();
  // al cambiar la fecha del préstamo o la forma de pago, la primera cuota se vuelve a calcular sola
  ['pFec','pPer','pDom'].forEach(k=>document.getElementById(k).addEventListener('change',()=>{ $pri.value = priAuto(); verPri(); }));
  $dia.addEventListener('change',()=>{ $pri.value = primeraSemanalDefecto(g('pFec')||todayStr(), Number($dia.value)); verPri(); });
  $pri.addEventListener('change', verPri);
  verPri();
  ['pMon','pTas','pCuo','pPer','pMod'].forEach(k=>{ const el=document.getElementById(k); el.addEventListener('input',upd); el.addEventListener('change',upd); });
  const seg=document.getElementById('pSeg'); let segTocado=false;
  if(seg){ seg.addEventListener('input',()=>segTocado=true);
    document.getElementById('pMon').addEventListener('input',()=>{ if(!segTocado && Number(DB.config.seguroPct)) seg.value=fmtIn(num(g('pMon'))*DB.config.seguroPct/100); }); }
  const mon=document.getElementById('pMon');
  mon.addEventListener('blur',()=>{ const n=num(mon.value); if(n) mon.value=fmtIn(n); });
  const verFuente = ()=>{ const cl=clienteById(g('pCli')); const r=cl&&cl.cobradorId&&userById(cl.cobradorId);
    const w=document.getElementById('pFueW'); w.style.display = r&&r.rol==='cobrador' ? '' : 'none';
    if(r) w.querySelector('option[value=ruta]').textContent = `De la caja de ${rutaDe(r)} (la entrega el cobrador)`; };
  verFuente();
  const verDup = ()=>{ const cl=clienteById(g('pCli')), w=document.getElementById('pDup'); if(!w) return;
    const o = isAdmin() ? otrasRutas(cl) : [];
    w.style.display = o.length ? '' : 'none';
    if(o.length) w.innerHTML = `Este cliente también está en <b>${esc(o.map(r=>r?nombreRuta(r):'la oficina').join(', '))}</b>. Revisa que no tenga deuda allá antes de prestarle.`; };
  verDup();
  let histDet = false;
  const verHist = ()=>{ const cli=g('pCli'), w=document.getElementById('pHistW'); if(!w) return;
    const ok = cli && cli!=='__new'; w.style.display = ok ? '' : 'none'; if(!ok) return;
    document.getElementById('pHist').innerHTML = htmlHistorialCliente(cli, id||null, histDet);
    document.getElementById('pHistBtn').textContent = histDet ? 'Ver resumen' : 'Ver cada crédito'; };
  document.getElementById('pHistBtn').onclick = ()=>{ histDet=!histDet; verHist(); };
  document.getElementById('pCli').addEventListener('change', verHist);
  verHist();
  document.getElementById('pCli').addEventListener('change',verDup);
  document.getElementById('pCli').addEventListener('change',verFuente);
  document.getElementById('pCli').addEventListener('change',e=>{
    if(e.target.value==='__new'){
      const keep = {fecha:g('pFec'),monto:num(g('pMon')),tasa:num(g('pTas')),cuotas:Math.round(num(g('pCuo'))),modoInteres:g('pMod'),periodo:g('pPer'),excluirDomingos:document.getElementById('pDom').checked,nota:g('pNot'),fuente:g('pFue'),_fotos:1};
      modalCliente(null, cid=>modalPrestamo(id,cid,keep));
    }
  });
  upd();
  document.getElementById('pSave').onclick = async ()=>{
    const cli=g('pCli'), monto=num(g('pMon')), tasa=num(g('pTas')), nCuotas=Math.round(num(g('pCuo'))), periodo=g('pPer'), modo=g('pMod');
    if(!cli||cli==='__new') return toast('Selecciona el deudor');
    if(monto<=0) return toast('Escribe el valor del préstamo');
    if(nCuotas<1 || nCuotas>1000) return toast('Escribe cuántas cuotas (entre 1 y 1000)');
    const c = calcularCuotas(monto,tasa,nCuotas,periodo,modo);
    const meses = c.meses;
    const data = {clienteId:cli,fecha:g('pFec')||todayStr(),monto,tasa,meses,periodo,modoInteres:modo,excluirDomingos:document.getElementById('pDom').checked,nota:g('pNot').trim(),
      cuotas:c.cuotas,valorCuota:c.valorCuota,interesMes:c.interesMes,total:c.total};
    const noC = [...document.querySelectorAll('.pNoC')].filter(x=>x.checked).map(x=>Number(x.value));
    if(noC.length > 3) return toast('Máximo 3 días sin cobro por semana');
    if(noC.length) data.diasNoCobro = noC; else if(id && noCobroDe(p).size) data.diasNoCobro = [];
    if(!isAdmin() && data.fecha < ymd(new Date(parseD(todayStr()).getTime()-DIAS_CREDITO_ATRAS*864e5))) return toast(`La fecha del crédito puede ser máximo ${DIAS_CREDITO_ATRAS} días atrás`);
    if(data.fecha > todayStr()) return toast('La fecha del préstamo no puede ser futura');
    const pri = g('pPri');
    if(pri && pri<=data.fecha) return toast('La primera cuota debe ser después de la fecha del préstamo');
    if(pri && pri!==ymd(addPeriodo(parseD(data.fecha), periodo, data.excluirDomingos))) data.primeraCuota = pri;
    else if(id && p.primeraCuota) data.primeraCuota = '';   // vuelve a la automática
    let cobP = (clienteById(cli)||{}).cobradorId || '';
    data.fuente = document.getElementById('pFueW').style.display==='none' ? 'oficina' : document.getElementById('pFue').value;
    if(!isAdmin()){
      // la ruta presta desde su caja; si pasa el tope, queda como solicitud para la oficina
      if(rutaBloqueada()) return;
      const maxC = Number(rutaCfg(ME.uid).maxCuotas)||0;
      if(maxC && c.cuotas > maxC) return avisar(`Tu ruta permite máximo ${maxC} cuotas por crédito. Este tiene ${c.cuotas}.`);
      cobP = ME.uid; data.fuente = 'ruta';
      const max = Number(rutaCfg(ME.uid).maxPrestamo)||0;
      const capOk = await revisarCapitalAlPrestar(ME.uid, monto);
      if(!puedePrestarRuta() || (max && monto > max) || capOk==='solicitud'){   // sin permiso, pasa el tope o sin capital: queda como solicitud para la oficina
        const pid = S.newId('prestamos');
        if(hayFotos(FOTOS_TMP)) guardarFotos(pid, cli, FOTOS_TMP).catch(falloNube);
        FOTOS_TMP = {};
        dbAdd('aprobaciones', {tipo:'prestamo', cobradorId:ME.uid, clienteId:cli, monto, tasa, meses, cuotas:c.cuotas, modoInteres:modo, periodo, excluirDomingos:data.excluirDomingos, nota:data.nota, fecha:todayStr(), estado:'pendiente', prestamoId:pid,
          ...(data.primeraCuota ? {primeraCuota:data.primeraCuota} : {}), ...(data.diasNoCobro && data.diasNoCobro.length ? {diasNoCobro:data.diasNoCobro} : {})});
        closeModal(); render();
        return avisar(!puedePrestarRuta() ? 'Tu ruta no tiene permiso para prestar directo. Quedó como solicitud: la oficina la debe aprobar antes de entregar la plata.' : capOk==='solicitud' ? `Tu ruta no tiene capital disponible para este crédito (quedan ${fmt(Math.max(0,capitalRuta(ME.uid).disponible))}). Quedó como solicitud para que la oficina lo apruebe o le añada capital.`
          : max ? `El crédito pasa el tope de tu ruta (${fmt(max)}). Quedó como solicitud y la oficina lo debe aprobar antes de entregar la plata.` : 'Quedó como solicitud. La oficina la debe aprobar antes de entregar la plata.');
      }
    }
    if(!id && isAdmin() && cobP && !await revisarCapitalAlPrestar(cobP, monto)) return;
    if(id){ if(cli!==p.clienteId) data.cobradorId=cobP; dbUpd('prestamos',id,data); }
    else {
      const pid = dbAdd('prestamos',{...data, cobradorId:cobP});
      registrarSeguro(seg?num(seg.value):0, pid, cli, cobP, data.fuente==='ruta');
      if(hayFotos(FOTOS_TMP)) guardarFotos(pid, cli, FOTOS_TMP).catch(falloNube);
      FOTOS_TMP = {};
    }
    closeModal(); toast(id?'Préstamo actualizado':'Préstamo creado');
    if(!id && view!=='prestamos') go('prestamos'); else render();
  };
}
async function borrarPrestamo(id){
  const n = pagosDe(id).length;
  if(!await confirmar(`¿Borrar este préstamo${n?` y sus ${n} pagos`:''}? Esta acción no se puede deshacer.`)) return;
  for(const x of pagosDe(id)) dbDel('pagos',x.id);
  dbDel('prestamos',id);
  closeModal(); render(); toast('Préstamo borrado');
}

function modalPago(prestamoId, pagoId, fecha){
  const pago = pagoId ? DB.pagos.find(x=>x.id===pagoId) : null;
  if(!pago && !isAdmin() && rutaBloqueada()) return;
  if(pago && !puedeEditarPago(pago)) return avisar(isAdmin() ? 'Solo el dueño puede editar pagos.' : 'Solo puedes corregir los pagos que tú registraste hoy, antes de cerrar la ruta.');
  const rutaEdita = !!pago && !isAdmin();     // la ruta corrige valor, medio y nota; no cambia el préstamo ni la fecha
  const oficinaEdita = !!pago && isAdmin();   // la oficina también le cambia la fecha, para que quede como en el cuaderno
  if(!isAdmin()) fecha = todayStr();          // la ruta solo registra pagos del día
  const activos = DB.prestamos.filter(p=>estadoPrestamo(p).estado!=='Pagado' || p.id===prestamoId);
  const sel = pago? pago.prestamoId : (prestamoId||'');
  openModal(`<h3>${pago?'Editar pago':'Registrar pago'}</h3>
  <div class="form">
    <label class="f full">Préstamo<select class="input" id="gPre" ${pago&&!isCeo()?'disabled':''}><option value="">— Selecciona —</option>${activos.sort((a,b)=>nombreCliente(a.clienteId).localeCompare(nombreCliente(b.clienteId))).map(p=>`<option value="${p.id}" ${p.id===sel?'selected':''}>${esc(nombreCliente(p.clienteId))} · ${fmt(p.monto)} · ${p.periodo.toLowerCase()}</option>`).join('')}</select></label>
    <label class="f full">Fecha del pago<input type="date" class="input" id="gFec" value="${pago?pago.fecha:(fecha||todayStr())}" ${isAdmin()?'':'disabled'}></label>
    ${oficinaEdita?`<p class="muted full" style="margin:-6px 0 0;font-size:12.5px">Pon la fecha en que el cliente de verdad pagó (como en tu cuaderno). El sistema reacomoda las cuotas, la mora y el cuadre de ese día.</p>`:''}
    ${rutaEdita?`<p class="muted full" style="margin:0;font-size:12.5px">Pago registrado a las ${pago.creado?new Date(pago.creado).toLocaleTimeString('es-CO',{hour:'numeric',minute:'2-digit'}):'—'} por ${fmt(pago.monto)}. Corrige el valor si el cliente pagó más (por ejemplo, una cuota adelantada).</p>`:''}
    <label class="f">Cuotas que paga<div class="row" style="flex-wrap:nowrap;gap:6px"><button type="button" class="btn" id="gNMenos" style="padding:0 14px">−</button><input class="input" id="gNC" inputmode="numeric" style="text-align:center;min-width:0"><button type="button" class="btn" id="gNMas" style="padding:0 14px">+</button></div></label>
    <label class="f">Valor pagado<input class="input" id="gVal" inputmode="numeric" value="${pago?fmtIn(pago.monto):''}"></label>
    <div class="muted full" id="gNTxt" style="font-size:12.5px;margin-top:-6px;min-height:16px"></div>
    <div class="f full" style="display:block"><span style="display:block">¿Cómo pagó?</span><div class="seg" id="gMedio">
      <button type="button" data-m="efectivo" class="${(pago?pago.medio:'')!=='transferencia'?'on':''}">Efectivo</button>
      <button type="button" data-m="transferencia" class="${(pago?pago.medio:'')==='transferencia'?'on':''}">Transferencia</button>${pago?'':'<button type="button" data-m="mixto">Efectivo + transferencia</button>'}</div></div>
    <div class="f full" id="gMixW" style="display:none"><div class="row" style="gap:12px;align-items:flex-end;flex-wrap:wrap">
      <label class="f" style="flex:1;min-width:150px">¿Cuánto por transferencia?<input class="input" id="gTrf" inputmode="numeric" placeholder="Ej: 10.000"></label>
      <div class="f" style="flex:1;min-width:150px"><span>En efectivo</span><b id="gEfe" style="font-size:18px;padding:8px 0">—</b></div></div></div>
    <div class="f full" id="gCompW" style="display:${(pago?pago.medio:'')==='transferencia'?'':'none'}"><span>Comprobante de la transferencia</span>
      <div class="row"><label class="btn sm">Cámara<input type="file" accept="image/*" capture="environment" hidden onchange="cargarComprobante(this)"></label>
      <label class="btn sm">Galería<input type="file" accept="image/*" hidden onchange="cargarComprobante(this)"></label><span id="gCompOk" class="muted" style="font-size:12.5px">${pago&&pago.comprobante?'Ya tiene comprobante':'Sin adjuntar'}</span></div></div>
    <label class="f full">Nota<input class="input" id="gNot" value="${esc(pago?pago.nota:'')}" placeholder="Opcional"></label>
  </div>
  <div id="gInfo" class="calcbox" style="margin-top:14px"></div>
  <div class="actions">${pago&&puedeEditarPago(pago)&&(isCeo()||!isAdmin())?`<button class="btn danger" style="margin-right:auto" onclick="borrarPago('${pago.id}')">Borrar pago</button>`:''}<button class="btn" onclick="closeModal()">Cancelar</button><button class="btn pri" id="gSave">Guardar pago</button></div>`);
  const info = ()=>{
    const id=document.getElementById('gPre').value; const box=document.getElementById('gInfo');
    if(!id){ box.style.display='none'; return; }
    box.style.display='';
    const p=DB.prestamos.find(x=>x.id===id), e=estadoPrestamo(p);
    box.innerHTML=`<div><div class="l">Cuota</div><div class="v">${fmt(p.valorCuota)}</div></div>
      <div><div class="l">Pendiente hasta hoy</div><div class="v" style="color:${e.atraso?'var(--red)':'inherit'}">${fmt(e.atraso)}</div></div>
      <div><div class="l">Saldo</div><div class="v">${fmt(e.saldo + (pago?pago.monto:0))}</div></div>
      <div><div class="l">Cuotas pagadas</div><div class="v">${e.cuotasPagadas}/${p.cuotas}</div></div>
      ${pago?`<div style="grid-column:1/-1" class="row"><span class="muted" style="font-size:12.5px">Corregir a:</span>
        <button type="button" class="btn sm" data-v="${pago.monto + p.valorCuota}">+1 cuota adelantada · ${fmt(pago.monto + p.valorCuota)}</button>
        ${pago.monto>p.valorCuota+0.5?`<button type="button" class="btn sm" data-v="${pago.monto - p.valorCuota}">−1 cuota · ${fmt(pago.monto - p.valorCuota)}</button>`:''}</div>`:`<div style="grid-column:1/-1" class="row"><span class="muted" style="font-size:12.5px">Llenar con:</span>
        <button type="button" class="btn sm" data-v="${Math.min(p.valorCuota, e.saldo)}">1 cuota · ${fmt(Math.min(p.valorCuota, e.saldo))}</button>
        ${e.atraso>p.valorCuota+0.5?`<button type="button" class="btn sm" data-v="${Math.min(e.atraso, e.saldo)}">Todo lo atrasado · ${fmt(Math.min(e.atraso, e.saldo))}</button>`:''}
        ${e.saldo>Math.max(p.valorCuota, e.atraso)+0.5?`<button type="button" class="btn sm" data-v="${e.saldo}">Saldo total · ${fmt(e.saldo)}</button>`:''}</div>`}`;
    // oficina: días atrasados a los que se les puede dar dominical (pico y placa, fuerza mayor) sin salir de aquí
    if(isAdmin() && !pago) box.insertAdjacentHTML('beforeend', htmlDiasAtrasados(p, e));
    box.querySelectorAll('button[data-dd]').forEach(b=>b.onclick=()=>{ darDiaRapido(p.id, b.dataset.dd); info(); syncCuotas(); });
    box.querySelectorAll('button[data-v]').forEach(b=>b.onclick=()=>{ const v=document.getElementById('gVal'); v.value=fmtIn(Number(b.dataset.v)); syncCuotas(); v.focus(); });
    // por defecto se sugiere UNA cuota (no todo lo atrasado), para no registrar de más por error
    const val=document.getElementById('gVal'); if(!pago && !val.value) val.value=fmtIn(Math.min(p.valorCuota, e.saldo));
  };
  /* número de cuotas: el cobrador escribe cuántas paga (ej. 3 adelantadas) y el valor se calcula solo */
  const nc=document.getElementById('gNC'), nTxt=document.getElementById('gNTxt');
  let porContador = false;   // true cuando el valor salió de escoger el número de cuotas
  const datosCuota = ()=>{ const p=DB.prestamos.find(x=>x.id===document.getElementById('gPre').value); if(!p) return null;
    const e=estadoPrestamo(p), saldo=e.saldo + (pago&&pago.prestamoId===p.id?pago.monto:0), vc=Number(p.valorCuota)||0;
    return {vc, saldo, max: vc>0 ? Math.max(1, Math.ceil(saldo/vc - 1e-6)) : 1}; };
  const pintaN = ()=>{ const d=datosCuota(), n=Math.round(num(nc.value)), m=num(val.value);
    if(!d || !d.vc){ nTxt.textContent=''; return; }
    nTxt.innerHTML = n>=1 && Math.abs(m - Math.min(n*d.vc, d.saldo))<0.5
      ? `${n} cuota${n>1?'s':''} × ${fmt(d.vc)} = <b>${fmt(m)}</b>${n*d.vc > d.saldo+0.5?' (lo que queda del crédito)':''}`
      : m>0 ? `Equivale a ${(Math.round(m/d.vc*10)/10).toLocaleString('es-CO')} cuota(s)` : ''; };
  const ponerCuotas = n=>{ const d=datosCuota(); if(!d || !d.vc) return;
    n=Math.min(d.max, Math.max(1, Math.round(n)||1)); nc.value=n; val.value=fmtIn(Math.min(n*d.vc, d.saldo)); pintaN(); };
  // si escriben el valor a mano, se muestra a cuántas cuotas equivale
  const syncCuotas = ()=>{ const d=datosCuota(), m=num(val.value);
    if(d && d.vc && m>0){ const n=Math.round(m/d.vc); nc.value = (n>=1 && (Math.abs(m-n*d.vc)<0.5 || Math.abs(m-d.saldo)<0.5 && n===d.max)) ? n : (Math.abs(m-d.saldo)<0.5 ? d.max : ''); }
    else nc.value=''; pintaN(); };
  nc.addEventListener('input',()=>{ const n=Math.round(num(nc.value)); if(n>=1){ porContador=true; ponerCuotas(n); } else pintaN(); });
  nc.addEventListener('blur',()=>{ if(!nc.value) syncCuotas(); });
  document.getElementById('gNMenos').onclick=()=>{ porContador=true; ponerCuotas((Math.round(num(nc.value))||1)-1); };
  document.getElementById('gNMas').onclick=()=>{ porContador=true; ponerCuotas((Math.round(num(nc.value))||0)+1); };
  document.getElementById('gPre').addEventListener('change',()=>{ if(!pago) document.getElementById('gVal').value=''; info(); syncCuotas(); });
  const val=document.getElementById('gVal'); val.addEventListener('blur',()=>{ const n=num(val.value); if(n) val.value=fmtIn(n); });
  val.addEventListener('input', ()=>{ porContador=false; syncCuotas(); });
  info(); syncCuotas();
  COMP_TMP = '';
  let medio = (pago&&pago.medio==='transferencia') ? 'transferencia' : 'efectivo';
  document.querySelectorAll('#gMedio button').forEach(b=>b.onclick=()=>{ medio=b.dataset.m;
    document.querySelectorAll('#gMedio button').forEach(x=>x.classList.toggle('on', x===b));
    document.getElementById('gCompW').style.display = medio!=='efectivo' ? '' : 'none';
    document.getElementById('gMixW').style.display = medio==='mixto' ? '' : 'none'; pintaMixto(); });
  // pago mixto: una parte por transferencia y el resto en efectivo
  const trf = document.getElementById('gTrf');
  const pintaMixto = ()=>{ const t=num(trf.value), m=num(val.value), e=document.getElementById('gEfe');
    e.textContent = t>0 && t<m ? fmt(m-t) : '—'; e.style.color = t>=m && t>0 ? 'var(--red)' : ''; };
  trf.addEventListener('input', pintaMixto); trf.addEventListener('blur',()=>{ const n=num(trf.value); if(n) trf.value=fmtIn(n); });
  val.addEventListener('input', pintaMixto);
  document.getElementById('gSave').onclick=async ()=>{
    const pid=document.getElementById('gPre').value, monto=num(val.value), f=document.getElementById('gFec').value||todayStr();
    if(!pid) return toast('Selecciona el préstamo');
    if(monto<=0) return toast('Escribe el valor pagado');
    const p=DB.prestamos.find(x=>x.id===pid), e=estadoPrestamo(p);
    const saldo = e.saldo + (pago&&pago.prestamoId===pid?pago.monto:0);
    if(monto > saldo+0.5 && !await confirmar(`El pago (${fmt(monto)}) es mayor que el saldo (${fmt(saldo)}). ¿Guardar de todas formas?`)) return;
    const porCuotas = porContador && Math.round(num(nc.value))>=1 && Math.abs(monto - Math.min(Math.round(num(nc.value))*p.valorCuota, saldo))<0.5;
    if(!pago && !porCuotas && monto > p.valorCuota*1.5 + 0.5 && monto <= saldo+0.5 && !await confirmar(`Vas a registrar ${fmt(monto)}, que equivale a ${(Math.round(monto/p.valorCuota*10)/10).toLocaleString('es-CO')} cuotas de ${fmt(p.valorCuota)}.\n\n¿Es correcto?`, {ok:'Sí, registrar'})) return;
    const nota=document.getElementById('gNot').value.trim();
    const montoTrf = medio==='mixto' ? num(trf.value) : 0;
    if(medio==='mixto' && !(montoTrf>0 && montoTrf<monto)) return toast('Escribe cuánto pagó por transferencia (menos que el total)');
    if(medio!=='efectivo' && !COMP_TMP && !(pago&&pago.comprobante) && !await confirmar('No adjuntaste el comprobante de la transferencia. ¿Guardar así?', {ok:'Guardar sin comprobante'})) return;
    const conComp = medio==='transferencia' && (!!COMP_TMP || !!(pago&&pago.comprobante));
    if(pago && rutaEdita){
      if(Math.abs(monto-pago.monto)<0.5 && medio===(pago.medio||'efectivo') && nota===(pago.nota||'') && !COMP_TMP){ closeModal(); return; }
      dbUpd('pagos',pago.id,{monto,nota,medio,comprobante:conComp,editadoPor:ME.uid,editadoEn:Date.now()});
      if(COMP_TMP && !pago.comprobante) guardarComprobante(pago.id, pago.prestamoId, pago.cobradorId||''); else COMP_TMP='';
      closeModal(); render(); toast('Pago corregido');
      if(viewState._reopen){ viewState._reopen=0; modalDetalle(pago.prestamoId); } else modalRecibo(pago.id);
      return;
    }
    if(pago && f!==pago.fecha){
      if(f > todayStr()) return toast('La fecha del pago no puede ser futura');
      const cerrado = pago.cobradorId && cierreDe(pago.cobradorId, f), cerradoAntes = pago.cobradorId && cierreDe(pago.cobradorId, pago.fecha);
      if((cerrado || cerradoAntes) && !await confirmar(`Vas a mover este pago del ${fdate(pago.fecha)} al ${fdate(f)}.${cerradoAntes?`\n\nEl ${fdate(pago.fecha)} ya está cerrado en el cuadre de ${nombreRuta(pago.cobradorId)}.`:''}${cerrado?`\n\nEl ${fdate(f)} ya está cerrado en el cuadre de ${nombreRuta(pago.cobradorId)}.`:''}\n\nEl cuadre guardado de ese día no cambia solo: si quieres que lo refleje, reábrelo y vuelve a cerrarlo.`, {ok:'Cambiar fecha'})) return;
    }
    if(pago){ dbUpd('pagos',pago.id,{...(isCeo()?{prestamoId:pid, cobradorId:p.cobradorId||''}:{}),fecha:f,monto,nota,medio,comprobante:conComp,editadoPor:ME.uid,editadoEn:Date.now()});
      if(COMP_TMP) guardarComprobante(pago.id, pid, p.cobradorId||''); }
    else {
      const bt=document.getElementById('gSave'); bt.disabled=true; bt.textContent='Registrando…';
      const gps = await gpsParaPago();
      if(medio==='mixto'){
        // se guardan dos pagos con la misma hora: uno por transferencia y otro en efectivo (el recibo los junta)
        const t0 = Date.now(), base = {prestamoId:pid,fecha:f,nota,cobradorId:p.cobradorId||'',registradoPor:ME.uid,creado:t0};
        const idT = dbAdd('pagos',Object.assign({}, base, {monto:montoTrf, medio:'transferencia', comprobante:!!COMP_TMP}, gps));
        if(COMP_TMP) guardarComprobante(idT, pid, p.cobradorId||'');
        const idE = dbAdd('pagos',Object.assign({}, base, {monto:Math.round((monto-montoTrf)*100)/100, medio:'efectivo', comprobante:false}, gps));
        closeModal(); render(); viewState._reopen=0; modalRecibo(idE); return;
      }
      const nuevo = dbAdd('pagos',Object.assign({prestamoId:pid,fecha:f,monto,nota,cobradorId:p.cobradorId||'',registradoPor:ME.uid,medio,comprobante:conComp}, gps));
      if(COMP_TMP) guardarComprobante(nuevo, pid, p.cobradorId||'');
      closeModal(); render(); viewState._reopen=0; modalRecibo(nuevo); return;
    }
    closeModal(); render(); toast('Pago registrado');
    if(viewState._reopen){ viewState._reopen=0; modalDetalle(pid); }
  };
}
async function borrarPago(id){
  const x = DB.pagos.find(y=>y.id===id);
  // la ruta solo borra los pagos que ella registró hoy, antes de cerrar el día (queda en la auditoría del dueño)
  if(!puedeEditarPago(x)) return avisar('Solo puedes borrar los pagos que tú registraste hoy, antes de cerrar la ruta.');
  if(!await confirmar(isCeo() ? '¿Borrar este pago?' : `¿Borrar este pago de ${fmt(x.monto)}? Úsalo solo si lo registraste por error. La oficina verá que lo borraste.`, {ok:'Borrar pago'})) return;
  dbDel('pagos',id); closeModal(); render(); toast('Pago borrado');
}

/* fecha en que quedó cubierta cada cuota, aplicando los pagos en orden de fecha (como en el cuaderno) */
function fechasPagoCuotas(p, e){ return asignarPagos(p, e); }
/* ---------- ordenar los pagos como en el cuaderno ----------
   Lo que venía de otro sistema (pago "importado", sin días) se reparte en los días en que de verdad pagó.
   Los pagos registrados en Kuota no se tocan aquí (se les cambia la fecha uno por uno en la pestaña Pagos).
   Lo importado no es plata que entró a la caja de Kuota, así que esto no cambia ningún cuadre. */
function modalOrdenarPagos(id){
  if(!isAdmin()) return;
  const p = DB.prestamos.find(x=>x.id===id); if(!p) return;
  const e = estadoPrestamo(p), hoy = todayStr(), vc = Number(p.valorCuota)||0;
  const imp = e.pagos.filter(x=>x.tipo==='importado'), totImp = imp.reduce((s,x)=>s+x.monto,0);
  const fijos = {}; for(const x of e.pagos.filter(x=>x.tipo!=='importado')) fijos[x.fecha] = (fijos[x.fecha]||0) + x.monto;
  const ya = {}; for(const x of imp.filter(x=>x.ordenado)) ya[x.fecha] = (ya[x.fecha]||0) + x.monto;
  const dias = [...new Set([...e.cron.filter(q=>q.fecha<=hoy).map(q=>q.fecha), ...Object.keys(ya), ...Object.keys(fijos)])].sort();
  const cuotaDe = f => (e.cron.find(q=>q.fecha===f)||{}).n;
  const fila = f => `<tr data-f="${f}"><td style="white-space:nowrap">${cuotaDe(f)?`<b>${cuotaDe(f)}</b> · `:''}${diaSem(f).slice(0,3)} ${fdateShort(f)}</td>
    <td class="num muted" style="font-size:12px">${fijos[f]?fmt(fijos[f])+' en Kuota':''}</td>
    <td style="white-space:nowrap"><label class="chk" style="display:inline-flex;gap:6px"><input type="checkbox" class="opC" ${ya[f]?'checked':''}> Pagó</label></td>
    <td><input class="input opV" inputmode="numeric" style="width:120px;text-align:right" value="${ya[f]?fmtIn(ya[f]):''}"></td></tr>`;
  openModal(`<div class="row" style="margin-bottom:6px"><h3 style="margin:0">Ordenar pagos · ${esc(nombreCliente(p.clienteId))}</h3><span class="spacer"></span><button class="btn sm ghost" onclick="closeModal()">✕</button></div>
  <p class="muted" style="margin:0 0 10px">Marca los días en que pagó según tu cuaderno. Lo que traía de otro sistema (<b>${fmt(totImp)}</b>) se reparte en esos días, y los días que no marques quedan como no pagados. Cuota: ${fmt(vc)}.</p>
  <div class="row" style="margin-bottom:8px"><button type="button" class="btn sm" id="opLlenar">Llenar en orden</button><button type="button" class="btn sm ghost" id="opLimpiar">Quitar todo</button><span class="spacer"></span><span id="opTot" style="font-size:13px"></span></div>
  <div class="tablewrap" style="max-height:48vh"><table><thead><tr><th>Día</th><th class="num">Ya en Kuota</th><th></th><th>Pagó (según cuaderno)</th></tr></thead><tbody id="opBody">${dias.map(fila).join('')}</tbody></table></div>
  <div class="row" style="margin-top:8px"><span class="muted" style="font-size:12.5px">¿Pagó otro día?</span><input type="date" class="input" id="opOtro" style="width:auto" max="${hoy}" min="${p.fecha}"><button type="button" class="btn sm" id="opAdd">Agregar día</button></div>
  <div class="actions"><button class="btn" onclick="closeModal()">Cancelar</button><button class="btn pri" id="opOk">Guardar orden</button></div>`, true);
  const body = document.getElementById('opBody');
  const filas = () => [...body.querySelectorAll('tr')];
  const total = () => filas().reduce((s,tr)=>s+num(tr.querySelector('.opV').value),0);
  const pinta = () => { const t = total(), d = t - totImp;
    document.getElementById('opTot').innerHTML = `Repartido <b>${fmt(t)}</b> de ${fmt(totImp)}${Math.abs(d)<0.5?' ✓':` · <span style="color:var(--red)">${d>0?'sobran':'faltan'} ${fmt(Math.abs(d))}</span>`}`; };
  const enlazar = tr => { const c=tr.querySelector('.opC'), v=tr.querySelector('.opV');
    c.onchange = ()=>{ if(c.checked && !num(v.value)){ const resta = Math.max(0, totImp - total()); v.value = fmtIn(Math.min(vc, resta||vc)); } if(!c.checked) v.value=''; pinta(); };
    v.oninput = ()=>{ c.checked = num(v.value)>0; pinta(); }; v.onblur = ()=>{ const n=num(v.value); if(n) v.value=fmtIn(n); }; };
  filas().forEach(enlazar);
  document.getElementById('opLlenar').onclick = ()=>{ let resta = totImp;
    filas().forEach(tr=>{ const v=tr.querySelector('.opV'), c=tr.querySelector('.opC'); const a = Math.min(vc, resta); v.value = a>0.5?fmtIn(a):''; c.checked = a>0.5; resta -= Math.max(0,a); }); pinta(); };
  document.getElementById('opLimpiar').onclick = ()=>{ filas().forEach(tr=>{ tr.querySelector('.opV').value=''; tr.querySelector('.opC').checked=false; }); pinta(); };
  document.getElementById('opAdd').onclick = ()=>{ const f = document.getElementById('opOtro').value; if(!f) return toast('Escoge el día');
    if(f>hoy || f<p.fecha) return toast('Ese día no está entre la fecha del crédito y hoy'); if(filas().some(tr=>tr.dataset.f===f)) return toast('Ese día ya está en la lista');
    const tmp=document.createElement('tbody'); tmp.innerHTML=fila(f); const tr=tmp.firstElementChild; const sig = filas().find(x=>x.dataset.f>f); body.insertBefore(tr, sig||null); enlazar(tr); pinta(); };
  pinta();
  document.getElementById('opOk').onclick = async ()=>{
    const nuevos = filas().map(tr=>({f:tr.dataset.f, m:num(tr.querySelector('.opV').value)})).filter(x=>x.m>0.5);
    const t = nuevos.reduce((s,x)=>s+x.m,0);
    if(Math.abs(t-totImp)>=0.5 && !await confirmar(`Repartiste ${fmt(t)}, pero lo que venía del otro sistema era ${fmt(totImp)}.\n\nEl total pagado del crédito ${t>totImp?'sube':'baja'} ${fmt(Math.abs(t-totImp))} (no cambia ningún cuadre de caja).\n\n¿Guardar así?`, {ok:'Guardar'})) return;
    if(nuevos.length + imp.length > 450) return avisar('Son demasiados días para guardarlos de una vez.');
    const b = document.getElementById('opOk'); b.disabled = true; b.textContent = 'Guardando…';
    const sets = nuevos.map(x=>({col:'pagos', id:S.newId('pagos'), data:{prestamoId:p.id, fecha:x.f, monto:x.m, tipo:'importado', ordenado:true, nota:'Importado · ordenado según cuaderno',
      cobradorId:p.cobradorId||'', registradoPor:ME.uid, creado:Date.now(), creadoPor:ME.uid}}));
    try{ await Promise.race([S.lote(sets, imp.map(x=>({col:'pagos', id:x.id}))), new Promise(r=>setTimeout(r, 8000))]); }   // sin señal queda en cola y sube al volver
    catch(err){ b.disabled=false; b.textContent='Guardar orden';
      return avisar(err && err.code==='permission-denied' ? 'Firebase no dejó guardar el orden: falta publicar las reglas nuevas.' : 'No se pudo guardar. Revisa la conexión e inténtalo de nuevo.'); }
    const ids = new Set(imp.map(x=>x.id)); DB.pagos = DB.pagos.filter(x=>!ids.has(x.id)).concat(sets.map(o=>Object.assign({id:o.id}, o.data)));
    if(typeof auditar==='function') auditar('ordenar', 'pagos', p.id, `${nombreCliente(p.clienteId)}: ${fmt(totImp)} importado repartido en ${nuevos.length} día(s)${Math.abs(t-totImp)>=0.5?' (total '+fmt(t)+')':''}`);
    closeModal(); render(); toast('Pagos ordenados como el cuaderno'); modalDetalle(p.id);
  };
}
function modalDetalle(id, tab='cuotas'){
  const p = DB.prestamos.find(x=>x.id===id); if(!p) return;
  const e = estadoPrestamo(p), c = clienteById(p.clienteId)||{};
  const hoy=todayStr();
  let acum=0;
  const pagadaEl = fechasPagoCuotas(p, e);
  const cuotasHtml = e.cron.map((q,k)=>{
    acum += p.valorCuota;
    const cubierta = pagadaEl[k] && pagadaEl[k].pag >= p.valorCuota - 0.5;
    const parcial = !cubierta && pagadaEl[k] && pagadaEl[k].pag > 0.5;
    const venc = q.fecha<=hoy;
    const pe = pagadaEl[k], tarde = pe && pe.fecha ? diasEntre(q.fecha, pe.fecha) : 0;
    let st = cubierta?`<span class="cuota-ok">Pagada${pe&&pe.fecha?' el '+fdateShort(pe.fecha):''}</span>${tarde>0?` <span class="muted" style="font-size:12px">(${tarde} día${tarde>1?'s':''} tarde)</span>`:pe&&pe.fecha&&tarde<0?` <span class="muted" style="font-size:12px">(adelantada)</span>`:''}`: parcial? '<span style="color:var(--amber)">Abono parcial</span>' : venc?'<span class="cuota-venc">Vencida</span>':'<span class="muted">Pendiente</span>';
    return `<tr><td>${q.n}</td><td>${fdate(q.fecha)}${q.fecha===hoy?' <span class="pill p-hoy">hoy</span>':''}</td><td class="num">${fmt(p.valorCuota)}</td><td class="num">${fmt(p.monto/p.cuotas)}</td><td class="num">${fmt(p.valorCuota - p.monto/p.cuotas)}</td><td>${st}</td></tr>`;
  }).join('');
  const pagosHtml = e.pagos.length? e.pagos.map(x=>`<tr><td>${fdate(x.fecha)}</td><td class="num">${fmt(x.monto)}</td><td>${esc(x.nota||'')}<div style="margin-top:3px">${etiquetaMedio(x)}</div></td><td class="muted" style="font-size:12px">${esc(nombreUsuario(x.registradoPor))}</td>${isAdmin()?`<td style="white-space:nowrap">${celdaGPSPago(x)}</td>`:''}<td class="right no-print" style="white-space:nowrap">${x.tipo!=='importado'&&x.tipo!=='renovacion'?`<button class="btn sm" onclick="modalRecibo('${x.id}')">Recibo</button> `:''}${puedeEditarPago(x)?`<button class="btn sm" onclick="viewState._reopen=1;modalPago(null,'${x.id}')">Editar</button>`:''}</td></tr>`).join('') : `<tr><td colspan="6" class="muted">Sin pagos todavía.</td></tr>`;
  openModal(`
  <div class="row" style="margin-bottom:6px">${ava(c.nombre)}<h3 style="margin:0">${esc(c.nombre||'(sin cliente)')}</h3>${pill(e)}<span class="spacer"></span>
    ${isNative()?'':'<button class="btn sm" onclick="window.print()">Imprimir</button>'}<button class="btn sm" onclick="modalHistorialCliente('${p.clienteId}')">Historial</button>${isCeo()?`<button class="btn sm" onclick="modalPrestamo('${p.id}')">Editar</button>`:''}${isCeo()&&e.estado!=='Pagado'?`<button class="btn sm ${p.castigado?'':'danger'}" onclick="castigarPrestamo('${p.id}',${p.castigado?'true':'false'})">${p.castigado?'Reactivar':'Castigar'}</button>`:''}${puedeRenovar(p)?`<button class="btn sm" onclick="modalRenovacion('${p.id}')">${isAdmin()?'Renovar':'Solicitar renovación'}</button>`:''}${e.estado!=='Pagado'&&puedeDarDia()?`<button class="btn sm" onclick="modalDarDia('${p.id}')">Dar día</button>`:''}${isAdmin()&&e.estado!=='Pagado'&&e.estado!=='Castigado'?`<button class="btn sm" onclick="modalDiaPago('${p.id}')">Fecha de cobro</button>`:''}<button class="btn sm pri" onclick="viewState._reopen=1;modalPago('${p.id}')">Registrar pago</button><button class="btn sm ghost" onclick="closeModal()">✕</button></div>
  <p class="muted" style="margin:0 0 14px">${esc(c.cedula||'')} ${c.tel1?'· '+esc(c.tel1):''} ${c.direccion?'· '+esc(c.direccion):''} ${btnComoLlegar(c)}${p.nota?'<br>Nota: '+esc(p.nota):''}</p>
  <div class="detail-grid">
    <div><div class="l">Fecha</div><div class="v">${fdate(p.fecha)}</div></div>
    <div><div class="l">Valor prestado</div><div class="v">${fmt(p.monto)}</div></div>
    <div><div class="l">Interés</div><div class="v">${fmtN(p.tasa)}% ${p.modoInteres==='total'?'sobre el préstamo':'mensual · '+fmtN(p.meses)+' mes(es)'}</div></div>
    <div><div class="l">Forma de pago</div><div class="v">${p.periodo.charAt(0)+p.periodo.slice(1).toLowerCase()} · ${p.cuotas} cuotas${textoDiaPago(p)}</div><div class="muted" style="font-size:12px">Primera cuota: ${fdate(primeraDe(p))}${noCobroDe(p).size?`<br>No se cobra: ${[...noCobroDe(p)].sort().map(d=>DIAS_SEM[d]).join(', ')} (pico y placa)`:''}</div></div>
    <div><div class="l">Valor cuota</div><div class="v">${fmt(p.valorCuota)}</div></div>
    <div><div class="l">Total a pagar</div><div class="v">${fmt(e.totalReal - e.multa.valor)}</div></div>
    <div><div class="l">Pagado</div><div class="v" style="color:var(--green)">${fmt(e.pagado)}</div></div>
    <div><div class="l">Saldo del crédito</div><div class="v">${fmt(e.saldoCuotas)}</div>${e.multa.valor?`<div class="muted" style="font-size:12px">Sin contar multas</div>`:''}</div>
    ${e.multa.valor?`<div><div class="l">Multas por cobrar</div><div class="v" style="color:var(--amber)">${fmt(e.multaPend)}</div><div class="muted" style="font-size:12px">${e.multa.tipo==='dia'?`${e.multa.n} día(s) de atraso × ${fmt(e.multa.porDia)}`:`${e.multa.veces} multa(s) por ${e.multa.n} no pagos`}${e.multaCobrada?' · ya cobradas '+fmt(e.multaCobrada):''}</div></div>`:''}
    <div><div class="l">En mora</div><div class="v" style="color:${e.atrasoMora?'var(--red)':'inherit'}">${fmt(e.atrasoMora)}${e.estado==='En mora'?` · ${textoMora(e)}`:''}</div>${e.estado==='En mora'?`<div class="muted" style="font-size:12px">${textoMoraLargo(e)}</div>`:''}</div>
    <div><div class="l">Próxima cuota</div><div class="v">${e.proxima?fdate(e.proxima.fecha):'—'}</div></div>
  </div>
  <div class="progress" style="margin-bottom:16px"><i style="width:${Math.min(100,e.pagado/e.totalReal*100)}%"></i></div>
  ${listaDiasDados(p)}
  <div class="tabs no-print"><button class="${tab==='cuotas'?'on':''}" onclick="modalDetalle('${id}','cuotas')">Cuotas (${p.cuotas})</button><button class="${tab==='pagos'?'on':''}" onclick="modalDetalle('${id}','pagos')">Pagos (${e.pagos.length})</button><button class="${tab==='fotos'?'on':''}" onclick="modalDetalle('${id}','fotos')">Fotos</button></div>
  <div class="tablewrap" style="max-height:380px">
  ${isAdmin()&&e.pagos.some(x=>x.tipo==='importado')?`<div class="banner no-print" style="margin:0 0 10px">Los pagos que vienen de otro sistema no tienen sus días.<span class="spacer"></span><button class="btn sm pri" onclick="modalOrdenarPagos('${p.id}')">Ordenar pagos como el cuaderno</button></div>`:''}
  ${tab==='cuotas'?`<table><thead><tr><th>#</th><th>Fecha</th><th class="num">Cuota</th><th class="num">Capital</th><th class="num">Interés</th><th>Estado</th></tr></thead><tbody>${cuotasHtml}</tbody></table>`
  :tab==='fotos'?`<div id="fotosBox" style="padding:4px 2px"><div class="empty">Cargando fotos…</div></div>`
  :`<table><thead><tr><th>Fecha</th><th class="num">Valor</th><th>Nota</th><th>Registró</th>${isAdmin()?'<th>GPS</th>':''}<th></th></tr></thead><tbody>${pagosHtml}</tbody></table>`}
  </div>`, true);
  if(tab==='fotos') cargarFotosDetalle(id);
}

function modalSalida(id){
  const s = id? DB.salidas.find(x=>x.id===id) : {fecha:todayStr(),concepto:'',valor:''};
  openModal(`<h3>${id?'Editar salida':'+ Registrar salida de dinero'}</h3>
  <div class="form">
    <label class="f">Fecha<input type="date" class="input" id="sFec" value="${s.fecha}"></label>
    <label class="f">Valor<input class="input" id="sVal" inputmode="numeric" value="${s.valor?fmtIn(s.valor):''}"></label>
    <label class="f full">Concepto<input class="input" id="sCon" value="${esc(s.concepto)}" placeholder="Ej: gasolina, papelería, pago cobrador"></label>
    ${cobradores().length?selectCaja('sCaja', id ? s.cobradorId : cajaPorDefecto()):''}
  </div>
  <div class="actions">${id?`<button class="btn danger" style="margin-right:auto" onclick="borrarSalida('${id}')">Borrar</button>`:''}<button class="btn" onclick="closeModal()">Cancelar</button><button class="btn pri" id="sSave">Guardar</button></div>`);
  document.getElementById('sSave').onclick=()=>{
    const v=num(document.getElementById('sVal').value), con=document.getElementById('sCon').value.trim();
    if(v<=0) return toast('Escribe el valor');
    if(!con) return toast('Escribe el concepto');
    const data={fecha:document.getElementById('sFec').value||todayStr(),concepto:con,valor:v};
    const cj=document.getElementById('sCaja'); if(cj) data.cobradorId=cj.value;
    if(id) dbUpd('salidas',id,data); else dbAdd('salidas',data);
    closeModal(); render(); toast('Salida guardada');
  };
}
async function borrarSalida(id){ if(!await confirmar('¿Borrar esta salida?')) return; dbDel('salidas',id); closeModal(); render(); }

function modalCapital(){
  openModal(`<h3>Aporte o retiro de capital</h3>
  <div class="form">
    <label class="f">Fecha<input type="date" class="input" id="kFec" value="${todayStr()}"></label>
    <label class="f">Tipo<select class="input" id="kTip"><option value="1">Aporte (entra plata)</option><option value="-1">Retiro (sale capital)</option></select></label>
    <label class="f">Valor<input class="input" id="kVal" inputmode="numeric"></label>
    <label class="f">Concepto<input class="input" id="kCon" placeholder="Ej: aporte socio"></label>
  </div>
  <div class="actions"><button class="btn" onclick="closeModal()">Cancelar</button><button class="btn pri" id="kSave">Guardar</button></div>`);
  document.getElementById('kSave').onclick=()=>{
    const v=num(document.getElementById('kVal').value); if(v<=0) return toast('Escribe el valor');
    const sign=Number(document.getElementById('kTip').value);
    dbAdd('capital',{fecha:document.getElementById('kFec').value||todayStr(),concepto:document.getElementById('kCon').value.trim()||(sign>0?'Aporte':'Retiro'),valor:v*sign});
    save(); closeModal(); render();
  };
}
async function borrarCapital(id){ if(!await confirmar('¿Borrar este movimiento?')) return; dbDel('capital',id); render(); }

function guardarAjustes(){
  const g=k=>document.getElementById(k).value;
  DB.config.negocio = g('sNeg').trim()||'Kuota';
  DB.config.capitalInicial = num(g('sCap'));
  DB.config.fechaCapital = g('sFecCap');
  DB.config.tasaDefecto = num(g('sTasa'));
  DB.config.modoInteres = g('sModo')==='mensual' ? 'mensual' : 'total';
  DB.config.factores = {DIARIO:num(g('fD'))||30,SEMANAL:num(g('fS'))||4,QUINCENAL:num(g('fQ'))||2,MENSUAL:num(g('fM'))||1};
  DB.config.redondeo = Number(g('sRed'));
  DB.config.excluirDomingos = document.getElementById('sDom').checked;
  cfgSave(); render(); toast('Ajustes guardados');
}

function csv(rows){
  return '﻿'+rows.map(r=>r.map(celdaSegura).join(';')).join('\r\n');
}
function exportCSV(tipo){
  let rows;
  if(tipo==='prestamos'){
    rows=[['DEUDOR','CEDULA','FECHA','VALOR PRESTAMO','% INTERES','No. DE MESES','PERIODO DE PAGO','No. DE CUOTAS','INTERES MENSUAL','VALOR CUOTA','CAPITAL X CUOTA','INTERES X CUOTA','TOTAL A PAGAR','PAGADO','DEUDA ACTUAL','ATRASO','ESTADO','NOTA']];
    for(const p of DB.prestamos){ const e=estadoPrestamo(p), c=clienteById(p.clienteId)||{};
      rows.push([c.nombre,c.cedula,p.fecha,Math.round(p.monto),p.tasa,p.meses,p.periodo,p.cuotas,Math.round(p.monto*p.tasa/100),Math.round(p.valorCuota),Math.round(p.monto/p.cuotas),Math.round(p.valorCuota-p.monto/p.cuotas),Math.round(e.totalReal),Math.round(e.pagado),Math.round(e.saldo),Math.round(e.atrasoMora),e.estado,p.nota||'']); }
  } else if(tipo==='pagos'){
    rows=[['FECHA','DEUDOR','VALOR','NOTA']];
    for(const x of [...DB.pagos].sort((a,b)=>a.fecha.localeCompare(b.fecha))){ const p=DB.prestamos.find(y=>y.id===x.prestamoId)||{}; rows.push([x.fecha,nombreCliente(p.clienteId),Math.round(x.monto),x.nota||'']); }
  } else if(tipo==='clientes'){
    rows=[['NOMBRE','# DE IDENTIFICACION','TELEFONO 1','TELEFONO 2','DIRECCION','CIUDAD','OBSERVACIONES']];
    for(const c of DB.clientes) rows.push([c.nombre,c.cedula,c.tel1,c.tel2,c.direccion,c.ciudad,c.obs]);
  } else if(tipo==='movimientos'){
    rows=[['FECHA','TIPO','MOVIMIENTO','DETALLE','REGISTRÓ','ENTRADA','SALIDA','SALDO EN CAJA']];
    for(const m of movimientos()) rows.push([m.fecha,TIPOS_MOV[m.tipo].t,m.concepto,m.detalle,m.por?nombreUsuario(m.por):'',Math.round(m.ent)||'',Math.round(m.sal)||'',Math.round(m.saldo)]);
  } else {
    rows=[['FECHA','CONCEPTO','VALOR']];
    for(const s of DB.salidas) rows.push([s.fecha,s.concepto,Math.round(s.valor)]);
  }
  descargar(`${tipo}_${todayStr()}.csv`, csv(rows), 'text/csv;charset=utf-8');
}
/* ---------- usuarios (solo administrador) ---------- */
VIEWS.usuarios = () => {
  const us=[...DB.users].sort((a,b)=>({ceo:0,admin:1,cobrador:2}[a.rol]-({ceo:0,admin:1,cobrador:2}[b.rol]))||(a.nombre||'').localeCompare(b.nombre||''));
  const c = cupos();
  const barra = (usados,cupo)=>`<div class="progress" style="margin-top:8px"><i style="width:${Math.min(100,usados/Math.max(1,cupo)*100)}%"></i></div>`;
  return `
  <div class="head"><div><h1>Usuarios</h1><p class="sub">Las personas que usan Kuota en tu negocio. Los usuarios nuevos los activa Kuota y se suman a tu mensualidad.</p></div>
  <div class="row"><button class="btn pri" onclick="modalUsuario()">+ Solicitar usuario</button></div></div>
  <div class="kpis">
    <div class="kpi sky"><div class="l">Administradores (incluye al CEO)</div><div class="v">${c.admins} de ${c.cupoAdmins}</div>${barra(c.admins,c.cupoAdmins)}</div>
    <div class="kpi cream"><div class="l">Rutas</div><div class="v">${c.cobradores} de ${c.cupoCobradores}</div>${barra(c.cobradores,c.cupoCobradores)}</div>
    <div class="kpi hl"><div class="l">Tu mensualidad</div><div class="v">${fmt(planMensual(EMPRESA||{}))}</div><div class="n">Ruta extra $20.000 · Admin extra $35.000</div></div>
  </div>
  <div class="card"><div class="tablewrap"><table><thead><tr><th>Nombre</th><th>Correo</th><th>Rol</th><th class="num">Clientes</th><th class="num">Plata en mano</th><th>Celular autorizado</th><th>Estado</th><th></th></tr></thead><tbody>
  ${us.map(u=>{const nc=DB.clientes.filter(x=>x.cobradorId===u.id).length; const cu=cuadreCobrador(u.id); return `<tr>
    <td><div class="who">${ava(u.nombre)}<div><b>${esc(u.nombre)}</b>${u.id===ME.uid?' <span class="muted" style="margin-left:6px">(tú)</span>':''}${u.rol==='cobrador'?`<div class="muted" style="font-size:12px">${esc(rutaDe(u))}</div>`:''}</div></div></td>
    <td>${esc(u.email)}</td><td>${u.rol==='ceo'?'<span class="pill p-hoy">CEO</span>':u.rol==='admin'?'<span class="pill p-pag">Admin</span>':'<span class="pill p-ok">Ruta</span>'}</td>
    <td class="num">${u.rol==='cobrador'?nc:'—'}</td><td class="num">${u.rol==='cobrador'?fmt(cu.enMano):'—'}</td><td>${celdaEquipo(u)}</td>
    <td>${u.estado==='pendiente'?'<span class="pill p-hoy">Pendiente de activar</span>':u.activo===false?'<span class="pill p-mora">Desactivado</span>':u.suspendido?'<span class="pill p-hoy">Suspendido</span>':'<span class="pill p-ok">Activo</span>'}</td>
    <td class="right" style="white-space:nowrap">${btnLiberar(u)} ${u.id!==ME.uid&&u.rol!=='ceo'?`<button class="btn sm" onclick="modalUsuario('${u.id}')">Editar</button>`:''}</td></tr>`}).join('')}
  </tbody></table></div></div>
  <p class="muted" style="font-size:13px;margin-top:14px">Al solicitar un usuario, Kuota lo revisa y lo activa; desde ese momento se cobra en tu mensualidad. Si desactivas a alguien, para volver a activarlo debes pedírselo a Kuota.</p>
  <p class="muted" style="font-size:13px">Cada ruta queda amarrada al celular (o navegador) desde el que entra la primera vez. Si alguien intenta entrar con ese usuario desde otro equipo, se bloquea y te avisamos aquí. Si la persona cambió de celular, usa “Liberar celular”.</p>`;
};
function cupos(){
  const act = DB.users.filter(u=>u.activo!==false);
  return { admins: act.filter(u=>u.rol==='ceo'||u.rol==='admin').length, cobradores: act.filter(u=>u.rol==='cobrador').length,
           cupoAdmins: Number((EMPRESA||{}).cupoAdmins)||1, cupoCobradores: Number((EMPRESA||{}).cupoCobradores)||1 };
}
function modalUsuario(id){
  const u = id ? userById(id) : null;
  if(u){
    openModal(`<h3>${esc(u.nombre)}</h3>
    <div class="form"><label class="f full">Nombre<input class="input" id="uNom" value="${esc(u.nombre)}"></label>
    ${u.rol==='cobrador'?`<label class="f full">Nombre de la ruta<input class="input" id="uRuta" value="${esc(u.ruta||'')}" placeholder="Ej: Ruta Norte"></label>${bloqueCapitalRuta(u.id)}${bloqueCfgRuta(u.id)}${bloqueNominaRuta(u.id)}`:''}
    <label class="f full">Correo<input class="input" value="${esc(u.email)}" disabled></label></div>
    <p class="muted" style="font-size:13px">¿Olvidó la contraseña? <button class="btn sm" id="uReset">Enviarle correo para cambiarla</button></p>
    ${u.activo!==false?`<div class="card pad" style="background:var(--panel-2);margin:6px 0 10px"><b>${u.suspendido?'Acceso suspendido':'Acceso activo'}</b>
      <p class="muted" style="font-size:13px;margin:4px 0 10px">${u.suspendido?'No puede entrar a Kuota. Sus clientes, préstamos y cuadres siguen intactos.':'Suspende el acceso cuando no deba trabajar o mientras cambia de celular. No se pierde ningún dato y lo reactivas cuando quieras, sin pedírselo a Kuota.'}</p>
      <div class="row"><button class="btn sm ${u.suspendido?'pri':''}" id="uSusp">${u.suspendido?'Reactivar acceso':'Suspender acceso'}</button>${u.rol==='cobrador'&&EQUIPOS.some(x=>x.id===u.id)?`<button class="btn sm" onclick="closeModal();liberarEquipo('${u.id}')">Liberar celular (equipo nuevo)</button>`:''}</div></div>
      <p class="muted" style="font-size:13px">Si esta persona ya no trabaja contigo, desactívala: deja de contar en tu mensualidad y para volver a activarla debes pedírselo a Kuota.</p>`:''}
    <div class="actions">${u.activo!==false?`<button class="btn danger" style="margin-right:auto" id="uOff">Desactivar</button>`:''}<button class="btn" onclick="closeModal()">Cancelar</button><button class="btn pri" id="uSave">Guardar</button></div>`);
    document.getElementById('uReset').onclick=()=>S.resetPassword(u.email).then(()=>toast('Correo enviado a '+u.email)).catch(()=>toast('No se pudo enviar el correo'));
    const bs=document.getElementById('uSusp'); if(bs) bs.onclick=async ()=>{ const nuevo=!u.suspendido;
      if(nuevo && !await confirmar(`¿Suspender el acceso de ${u.nombre}? No podrá entrar hasta que lo reactives. No se borra nada.`,{ok:'Suspender'})) return;
      dbUpd('users',u.id,{suspendido:nuevo}); closeModal(); render(); toast(nuevo?'Acceso suspendido':'Acceso reactivado'); };
    if(u.activo!==false) document.getElementById('uOff').onclick=async ()=>{ if(!await confirmar('¿Desactivar a '+u.nombre+'? Para reactivarlo tendrás que pedírselo a Kuota.',{peligro:true,ok:'Desactivar'})) return; dbUpd('users',u.id,{activo:false,estado:'desactivado'}); closeModal(); render(); toast('Usuario desactivado'); };
    document.getElementById('uSave').onclick=()=>{ const n=document.getElementById('uNom').value.trim(); if(!n) return toast('Escribe el nombre'); const d={nombre:n}; const r=document.getElementById('uRuta'); if(r) d.ruta=r.value.trim().slice(0,60); dbUpd('users',u.id,d); if(u.rol==='cobrador') guardarCfgRuta(u.id); closeModal(); render(); toast('Usuario actualizado'); };
    return;
  }
  openModal(`<h3>Solicitar usuario</h3>
  <p class="muted" style="margin-top:-8px">Kuota lo activa y se suma a tu mensualidad: ruta adicional ${fmt(PRECIOS.cobradorExtra)}/mes, administrador adicional ${fmt(PRECIOS.adminExtra)}/mes (tu plan incluye 1 de cada uno).</p>
  <div class="form">
    <label class="f full">Nombre de la persona<input class="input" id="uNom" placeholder="Ej: Pedro Gómez"></label>
    <label class="f full">Nombre de la ruta (si es cobrador)<input class="input" id="uRuta" placeholder="Ej: Ruta Norte"></label>
    <label class="f full">Capital para esa ruta (opcional)<input class="input" id="uCap" inputmode="decimal" placeholder="Ej: 40.000.000"></label>
    <label class="f">Correo<input class="input" id="uMail" type="email" autocomplete="off"></label>
    <label class="f">Contraseña inicial<input class="input" id="uPass" type="text" autocomplete="off" placeholder="Mínimo 8, con letras y números"></label>
    <label class="f full">Rol<select class="input" id="uRol"><option value="cobrador">Ruta (cobrador: cobra su ruta y crea clientes)</option><option value="admin">Admin (ve todo y registra, no edita ni borra)</option></select></label>
  </div>
  <div class="actions"><button class="btn" onclick="closeModal()">Cancelar</button><button class="btn pri" id="uSave">Enviar solicitud</button></div>`);
  document.getElementById('uSave').onclick=async ()=>{
    const nombre=document.getElementById('uNom').value.trim(), rol=document.getElementById('uRol').value;
    const email=document.getElementById('uMail').value.trim().toLowerCase(), pass=document.getElementById('uPass').value;
    if(!nombre) return toast('Escribe el nombre');
    if(!/^\S+@\S+\.\S+$/.test(email)) return toast('Escribe un correo válido');
    if(claveDebil(pass)) return toast(claveDebil(pass));
    const btn=document.getElementById('uSave'); btn.disabled=true; btn.textContent='Enviando…';
    try{ const ruta=rol==='cobrador'?(document.getElementById('uRuta').value.trim().slice(0,60)||''):''; const nuevoUid = await S.solicitarUsuario(nombre,email,pass,rol,ruta); const cap=num((document.getElementById('uCap')||{}).value); if(rol==='cobrador' && cap>0 && nuevoUid) dbAdd('caprutas',{cobradorId:nuevoUid, fecha:todayStr(), valor:cap, nota:'Capital inicial de la ruta'}); closeModal(); toast('Solicitud enviada a Kuota'); }
    catch(e){ btn.disabled=false; btn.textContent='Enviar solicitud';
      toast(e.code==='auth/email-already-in-use'?'Ese correo ya tiene un usuario':e.code==='auth/invalid-email'?'Correo no válido':'No se pudo enviar la solicitud'); }
  };
}

/* ---------- suscripción a Kuota ---------- */
VIEWS.suscripcion = () => {
  const emp = EMPRESA||{}, st = estadoSuscripcion(emp), c = cupos();
  const pagos = [...FACTURAS].sort((a,b)=>(b.fecha||'').localeCompare(a.fecha||''));
  const col = {activa:'var(--green)',gracia:'var(--amber)',vencida:'var(--red)',bloqueada:'var(--red)',pendiente:'var(--amber)'}[st.estado];
  return `
  <div class="head"><div><h1>Mi suscripción</h1><p class="sub">Tu plan de Kuota, cuándo vence y tus pagos.</p></div></div>
  <div class="kpis">
    <div class="kpi card"><div class="l">Estado</div><div class="v" style="color:${col};font-size:22px">${esc(st.texto)}</div><div class="n">${emp.pagadoHasta?'Pagado hasta el '+fdate(emp.pagadoHasta):''}</div></div>
    <div class="kpi hl"><div class="l">Mensualidad</div><div class="v">${fmt(planMensual(emp))}</div><div class="n">${c.cupoAdmins} admin · ${c.cupoCobradores} ruta${c.cupoCobradores>1?"s":""}</div></div>
    <div class="kpi sky"><div class="l">Próximo pago</div><div class="v" style="font-size:22px">${emp.pagadoHasta?fdate(sumarDias(emp.pagadoHasta,1)):'—'}</div><div class="n">Días de gracia: ${emp.diasGracia??5}</div></div>
  </div>
  <div class="grid2">
    <div class="card pad"><h2>Cómo pagar</h2>${instruccionesPago()}
      <h2 style="margin-top:20px">Detalle de tu mensualidad</h2>
      <table><tbody>${planDetalle(emp).map(([t,v])=>`<tr><td>${esc(t)}</td><td class="num">${fmt(v)}</td></tr>`).join('')}<tr><td><b>Total mensual</b></td><td class="num"><b>${fmt(planMensual(emp))}</b></td></tr></tbody></table></div>
    <div class="card pad"><h2>Pagos realizados</h2>
      ${pagos.length?`<table><tbody>${pagos.map(x=>`<tr><td>${fdate(x.fecha)}</td><td>${esc(x.concepto||'')}</td><td class="num">${fmt(x.valor)}</td></tr>`).join('')}</tbody></table>`:'<div class="empty">Aún no hay pagos registrados.</div>'}</div>
  </div>`;
};
function instruccionesPago(){
  const k = KUOTA||{};
  const filas = [['WhatsApp',k.whatsapp],['Nequi',k.nequi],['Cuenta bancaria',k.banco],['Correo',k.correo]].filter(x=>x[1]);
  return (filas.length?`<table><tbody>${filas.map(([t,v])=>`<tr><td class="muted">${t}</td><td><b>${esc(v)}</b></td></tr>`).join('')}</tbody></table>`:'<p class="muted">Comunícate con Kuota para conocer los medios de pago.</p>')
    + (k.notaPago?`<p class="muted" style="font-size:13px">${esc(k.notaPago)}</p>`:'')
    + (k.whatsapp?`<p><a class="btn pri" target="_blank" href="https://wa.me/${esc(String(k.whatsapp).replace(/\D/g,''))}?text=${encodeURIComponent('Hola, quiero pagar la suscripción de Kuota de '+((EMPRESA||{}).nombre||''))}">Escribir por WhatsApp</a></p>`:'');
}
function avisoSuscripcion(){
  const st = estadoSuscripcion(EMPRESA);
  if(st.estado==='gracia') return `<div class="banner">Tu suscripción de Kuota venció. ${isCeo()?`Paga antes del ${fdate(st.limite)} para que el sistema no se bloquee. <button class="btn sm" data-go="suscripcion">Ver cómo pagar</button>`:`Avísale al dueño del negocio: el sistema se bloquea el ${fdate(st.limite)}.`}</div>`;
  if(st.estado==='activa' && st.dias<=3 && isCeo()) return `<div class="banner">Tu mensualidad vence ${st.dias===0?'hoy':'en '+st.dias+' día'+(st.dias===1?'':'s')}. <button class="btn sm" data-go="suscripcion">Ver cómo pagar</button></div>`;
  return '';
}
function pantallaBloqueo(){
  const st = estadoSuscripcion(EMPRESA);
  const titulo = st.estado==='pendiente' ? 'Tu cuenta está pendiente de activación' : st.estado==='bloqueada' ? 'El sistema está suspendido' : 'El sistema está bloqueado por falta de pago';
  pantalla(`<img src="logo_dark.png" class="login-brand" alt="Kuota"><h1 style="font-size:22px">${titulo}</h1>
    <p class="sub">${ME.rol==='ceo'?'Para volver a usar Kuota, realiza el pago de tu suscripción y avísanos.':'Habla con el dueño del negocio para que reactive la suscripción.'}</p>
    ${ME.rol==='ceo'?`<div class="calcbox" style="grid-template-columns:1fr 1fr;margin:14px 0"><div><div class="l">Mensualidad</div><div class="v">${fmt(planMensual(EMPRESA||{}))}</div></div><div><div class="l">Pagado hasta</div><div class="v" style="font-size:15px">${EMPRESA&&EMPRESA.pagadoHasta?fdate(EMPRESA.pagadoHasta):'—'}</div></div></div>${instruccionesPago()}`:''}
    ${(()=>{ const n=pendLeer().length; return n?`<div class="banner" style="margin-top:14px"><b>Tus datos no se pierden.</b> En este celular hay ${n} registro${n===1?'':'s'} hecho${n===1?'':'s'} antes del bloqueo que aún no ${n===1?'está':'están'} en la nube. ${n===1?'Está guardado':'Están guardados'} aquí y se suben solos apenas se reactive la cuenta: vuelve a entrar desde este mismo equipo y no borres la app ni sus datos.</div>`:''; })()}
    <p style="text-align:center;margin-top:16px"><button class="btn" onclick="cerrarSesion()">Cerrar sesión</button></p>`);
}

/* ---------- renovaciones ----------
   El cliente debe un saldo (capital + intereses). Se le hace un préstamo nuevo:
   el saldo viejo se cancela con un "pago por renovación" (no es efectivo) y
   solo se le entrega en efectivo la diferencia (excedente). */
const efectivo = x => x.tipo !== 'renovacion' && x.tipo !== 'importado';   // cruces por renovación y saldos importados no son plata que entra
function puedeRenovar(p){
  const est = estadoPrestamo(p).estado;
  if(est==='Pagado' || est==='Castigado' || DB.renovaciones.some(r=>r.prestamoId===p.id && r.estado==='pendiente')) return false;
  const max = Number(rutaCfg(p.cobradorId).maxRenov)||0;                 // tope de renovaciones por cliente de la ruta
  if(max && !isCeo() && DB.prestamos.filter(x=>x.clienteId===p.clienteId && x.renovacionDe).length >= max) return false;
  return true;
}
function modalRenovacion(prestamoId, renovacionId){
  if(!isAdmin() && rutaBloqueada()) return;   // la ruta solo registra con el día abierto
  const ren = renovacionId ? DB.renovaciones.find(r=>r.id===renovacionId) : null;
  const p = DB.prestamos.find(x=>x.id===(ren?ren.prestamoId:prestamoId)); if(!p) return;
  const e = estadoPrestamo(p), cl = clienteById(p.clienteId)||{};
  const aprobar = !!ren, directo = !ren && isAdmin();
  const base = ren || { monto:p.monto, tasa:p.tasa, meses:p.meses, cuotas:p.cuotas, modoInteres:modoDe(p), periodo:p.periodo, excluirDomingos:p.excluirDomingos, nota:'' };
  if(!base.cuotas) base.cuotas = Math.max(1, Math.round((Number(base.meses)||1)*(DB.config.factores[base.periodo]||1)));
  if(!base.modoInteres) base.modoInteres = 'mensual';
  let modoDia = base.primeraCuota==='' ? 'hoy' : (aprobar && base.periodo==='SEMANAL' && base.primeraCuota ? 'escoger' : 'mismo');
  openModal(`<div class="row" style="margin-bottom:12px">${ava(cl.nombre)}<h3 style="margin:0">${aprobar?'Aprobar renovación':directo?'Renovar crédito':'Solicitar renovación'}</h3></div>
  <p class="muted" style="margin-top:-4px">${esc(cl.nombre||'')}${ren?' · solicitó '+esc(nombreUsuario(ren.creadoPor)):''}</p>
  <div class="calcbox" style="margin-bottom:14px">
    <div><div class="l">Préstamo actual</div><div class="v">${fmt(p.monto)}</div></div>
    <div><div class="l">Ya pagó</div><div class="v">${fmt(e.pagado)}</div></div>
    <div><div class="l">Debe hoy (con intereses)</div><div class="v" style="color:var(--red)">${fmt(e.saldo)}</div></div>
  </div>
  <div style="background:var(--panel-2);border-radius:var(--r-md);padding:12px 14px;margin-bottom:14px"><div class="row" style="margin-bottom:6px"><b>Historial del cliente</b><span class="spacer"></span><button type="button" class="btn sm ghost" onclick="modalHistorialCliente('${p.clienteId}')">Ver cada crédito</button></div>${htmlHistorialCliente(p.clienteId, null, false)}</div>
  <div class="form">
    <label class="f">Valor del nuevo préstamo<input class="input" id="rMon" inputmode="numeric" value="${fmtIn(base.monto)}"></label>
    <label class="f">Forma de pago<select class="input" id="rPer">${PERIODOS.map(x=>`<option ${x===base.periodo?'selected':''}>${x}</option>`).join('')}</select></label>
    <label class="f">Número de cuotas<input class="input" id="rCuo" inputmode="numeric" value="${esc(base.cuotas)}"></label>
    <label class="f">% de interés<input class="input" id="rTas" inputmode="decimal" value="${esc(num(base.tasa))}"></label>
    <label class="f">¿Cómo se cobra el interés?<select class="input" id="rMod"><option value="total" ${base.modoInteres==='total'?'selected':''}>Una vez sobre el préstamo</option><option value="mensual" ${base.modoInteres!=='total'?'selected':''}>Mensual (según la duración)</option></select></label>
    <div class="f full" id="rDiaW" style="display:block"><span style="display:block">¿Cuándo paga la primera cuota del nuevo crédito?</span>
      <div class="seg" id="rDia"><button type="button" data-d="mismo" class="${modoDia==='mismo'?'on':''}">Mismo día de siempre</button><button type="button" data-d="hoy" class="${modoDia==='hoy'?'on':''}">Contar desde hoy</button><button type="button" data-d="escoger" class="${modoDia==='escoger'?'on':''}">Escoger día</button></div>
      <div id="rEsc" style="display:none;margin-top:10px">${htmlDiaSemanal('rS')}</div>
      <div class="muted" id="rDiaTxt" style="font-size:12.5px;margin-top:6px"></div></div>
    <label class="f full">Nota<input class="input" id="rNot" value="${esc(base.nota||'')}" placeholder="Opcional"></label>
    ${directo ? htmlMedioEntrega() : ''}
  </div>
  <div class="calcbox" id="rCalc" style="margin-top:14px"></div>
  ${aprobar?'':`<p class="muted" style="font-size:12.5px">${directo?'El préstamo actual queda pagado con el nuevo y se registra la entrega del efectivo.':'El Admin o el CEO revisa la solicitud. Cuando la apruebe te aparece en tu ruta para que entregues el efectivo.'}</p>`}
  <div class="actions">${aprobar?`<button class="btn danger" style="margin-right:auto" id="rNo">Rechazar</button>`:''}<button class="btn" onclick="closeModal()">Cancelar</button><button class="btn pri" id="rOk">${aprobar?'Aprobar renovación':directo?'Renovar':'Enviar solicitud'}</button></div>`);
  const $=k=>document.getElementById(k);
  const medioEnt = directo ? activarMedioEntrega() : null;
  let pintaDia = ()=>{};
  const priEsc = activarDiaSemanal('rS', todayStr(), base.periodo==='SEMANAL' ? base.primeraCuota : '', ()=>pintaDia());
  const primera = ()=>{
    const per=$('rPer').value, hoy=todayStr();
    const normal = ymd(addPeriodo(parseD(hoy), per, base.excluirDomingos));
    if(per==='DIARIO') return {fecha:'', normal, txt:`Diario: empieza a pagar el ${fdate(normal)}.`, diario:true};
    const mismo = (aprobar && base.primeraCuota && base.primeraCuota>hoy) ? base.primeraCuota : siguienteMismoDia(p, per, hoy);
    if(modoDia==='escoger' && per==='SEMANAL'){ const f=priEsc(); return {fecha: f===normal?'':f, normal, txt:`Paga <b>${losDias(parseD(f).getDay())}</b>: primera cuota el <b>${fdate(f)}</b>.`}; }
    if(modoDia==='mismo') return {fecha: mismo===normal?'':mismo, normal, txt:`Sigue pagando los <b>${diaSem(mismo)}</b>: primera cuota el <b>${fdate(mismo)}</b>${mismo<normal?' (más pronto que contando desde hoy)':''}.`};
    return {fecha:'', normal, txt:`Primera cuota el <b>${fdate(normal)}</b> (${diaSem(normal)}), contando desde hoy.`};
  };
  pintaDia = ()=>{
    const sem = $('rPer').value==='SEMANAL';
    if(!sem && modoDia==='escoger'){ modoDia='mismo'; document.querySelectorAll('#rDia button').forEach(x=>x.classList.toggle('on',x.dataset.d==='mismo')); }
    $('rDia').querySelector('[data-d=escoger]').style.display = sem ? '' : 'none';
    $('rEsc').style.display = sem && modoDia==='escoger' ? '' : 'none';
    const f=primera(); $('rDia').style.display=f.diario?'none':''; $('rDiaTxt').innerHTML=f.txt; };
  document.querySelectorAll('#rDia button').forEach(b=>b.onclick=()=>{ modoDia=b.dataset.d; document.querySelectorAll('#rDia button').forEach(x=>x.classList.toggle('on',x===b)); pintaDia(); });
  $('rPer').addEventListener('change',pintaDia); pintaDia();
  const calc=()=>{
    const monto=num($('rMon').value), c=calcularCuotas(monto,num($('rTas').value),num($('rCuo').value),$('rPer').value,$('rMod').value);
    const exc=monto-e.saldo;
    $('rCalc').innerHTML=`<div><div class="l">Se descuenta lo que debe</div><div class="v">${fmt(e.saldo)}</div></div>
      <div><div class="l">Entregar en efectivo</div><div class="v" style="color:${exc<0?'var(--red)':'var(--green)'}">${fmt(exc)}</div></div>
      <div><div class="l">Nueva cuota</div><div class="v">${fmt(c.valorCuota)}</div><div class="muted" style="font-size:11.5px">${c.cuotas} ${(UNIDAD_CUOTA[$('rPer').value]||['',''])[1]}</div></div>
      <div><div class="l">Nuevo total a pagar</div><div class="v">${fmt(c.valorCuota*c.cuotas)}</div></div>`;
    return {monto,exc,c};
  };
  ['rMon','rTas','rCuo','rPer','rMod'].forEach(k=>{ $(k).addEventListener('input',calc); $(k).addEventListener('change',calc); }); calc();
  $('rMon').addEventListener('blur',()=>{ const n=num($('rMon').value); if(n) $('rMon').value=fmtIn(n); });
  if(aprobar) $('rNo').onclick=async ()=>{ if(!await confirmar('¿Rechazar esta solicitud de renovación?')) return; dbUpd('renovaciones',ren.id,{estado:'rechazada',revisadoPor:ME.uid,revisadoEn:Date.now()}); closeModal(); render(); toast('Renovación rechazada'); };
  $('rOk').onclick=async ()=>{
    const {monto,exc}=calc();
    if(monto<=0) return toast('Escribe el valor del nuevo préstamo');
    if(exc<0) return toast('El nuevo préstamo debe ser mayor o igual a lo que debe ('+fmt(e.saldo)+')');
    const nC=Math.round(num($('rCuo').value)); if(!(nC>=1 && nC<=1000)) return toast('Escribe cuántas cuotas (entre 1 y 1000)');
    const datos={monto,tasa:num($('rTas').value),cuotas:nC,modoInteres:$('rMod').value,periodo:$('rPer').value,excluirDomingos:!!base.excluirDomingos,nota:$('rNot').value.trim()};
    datos.meses = calcularCuotas(monto,datos.tasa,nC,datos.periodo,datos.modoInteres).meses;
    datos.primeraCuota = primera().fecha || '';   // '' = contar desde hoy
    if(!isAdmin()){
      dbAdd('renovaciones',{prestamoId:p.id,clienteId:p.clienteId,cobradorId:p.cobradorId||ME.uid,estado:'pendiente',saldoAlSolicitar:e.saldo,...datos});
      closeModal(); render(); toast('Solicitud de renovación enviada'); return;
    }
    const entrega = medioEnt && exc>0.5 ? await datosEntrega(medioEnt()) : null;
    if(medioEnt && exc>0.5 && !entrega) return;
    if(!await confirmar(`Renovar el crédito de ${cl.nombre}:\n\n• Se cancela lo que debe: ${fmt(e.saldo)}\n• Nuevo préstamo: ${fmt(monto)}\n• Entregar ${entrega&&entrega.medioEntrega==='transferencia'?'por transferencia':'en efectivo'}: ${fmt(exc)}\n\n¿Continuar?`)) return;
    ejecutarRenovacion(p, e.saldo, datos, ren, entrega);
    closeModal(); render(); toast(ren?'Renovación aprobada':'Crédito renovado');
  };
}
/* cómo se entrega la plata de una renovación: efectivo o transferencia (con comprobante) */
function htmlMedioEntrega(){
  return `<div class="f full" style="display:block"><span style="display:block">¿Cómo se entrega la plata?</span><div class="seg" id="eMedio">
      <button type="button" data-m="efectivo" class="on">Efectivo</button><button type="button" data-m="transferencia">Transferencia</button></div></div>
    <div class="f full" id="eCompW" style="display:none"><span>Comprobante de la transferencia</span>
      <div class="row"><label class="btn sm">Cámara<input type="file" accept="image/*" capture="environment" hidden onchange="cargarComprobante(this)"></label>
      <label class="btn sm">Galería<input type="file" accept="image/*" hidden onchange="cargarComprobante(this)"></label><span id="gCompOk" class="muted" style="font-size:12.5px">Sin adjuntar</span></div></div>`;
}
function activarMedioEntrega(){
  let medio = 'efectivo'; COMP_TMP = '';
  document.querySelectorAll('#eMedio button').forEach(b=>b.onclick=()=>{ medio=b.dataset.m;
    document.querySelectorAll('#eMedio button').forEach(x=>x.classList.toggle('on', x===b));
    document.getElementById('eCompW').style.display = medio==='transferencia' ? '' : 'none'; });
  return ()=>medio;
}
// datos de la entrega para guardar en la renovación; pregunta si falta el comprobante
async function datosEntrega(medio){
  if(medio==='transferencia' && !COMP_TMP && !await confirmar('No adjuntaste el comprobante de la transferencia. ¿Guardar así?', {ok:'Guardar sin comprobante'})) return null;
  // en efectivo no se guarda nada extra (así funciona también con las reglas anteriores de Firebase)
  if(medio!=='transferencia') return {};
  return { medioEntrega: 'transferencia', comprobanteEntrega: !!COMP_TMP };
}
const idCompRenov = renId => 'R' + renId;   // el comprobante de la entrega se guarda con este id
function ejecutarRenovacion(p, saldo, d, ren, entrega){
  const hoy=todayStr(), c=d.cuotas ? calcularCuotas(d.monto,d.tasa,d.cuotas,d.periodo,d.modoInteres||'mensual') : calcular(d.monto,d.tasa,d.meses,d.periodo);
  if(saldo>=1) dbAdd('pagos',{prestamoId:p.id,fecha:hoy,monto:saldo,tipo:'renovacion',nota:'Cancelado con renovación',cobradorId:p.cobradorId||'',registradoPor:ME.uid});
  const nuevoId=dbAdd('prestamos',{clienteId:p.clienteId,fecha:hoy,monto:d.monto,tasa:d.tasa,meses:c.meses||d.meses,periodo:d.periodo,modoInteres:d.modoInteres||'mensual',excluirDomingos:d.excluirDomingos,
    ...(d.primeraCuota && d.primeraCuota>hoy ? {primeraCuota:d.primeraCuota} : {}),
    nota:('Renovación'+(d.nota?' · '+d.nota:'')),cuotas:c.cuotas,valorCuota:c.valorCuota,interesMes:c.interesMes,total:c.total,cobradorId:p.cobradorId||'',renovacionDe:p.id,saldoCancelado:saldo});
  const exc=d.monto-saldo;
  // si la pidió un cobrador, él entrega el efectivo; si la hace la oficina, queda entregada de una vez
  const entregaCobrador = ren && ren.cobradorId;
  const info={estado:entregaCobrador?'aprobada':'entregada',nuevoPrestamoId:nuevoId,saldoCancelado:saldo,excedente:exc,revisadoPor:ME.uid,revisadoEn:Date.now(),fechaRenovacion:hoy,...d};
  if(ren) dbUpd('renovaciones',ren.id,info);
  else {
    const rid = dbAdd('renovaciones',{prestamoId:p.id,clienteId:p.clienteId,cobradorId:'',...info,...(entrega||{}),entregadoPor:ME.uid,entregadoEn:Date.now()});
    if(entrega && entrega.comprobanteEntrega) guardarComprobante(idCompRenov(rid), nuevoId, p.cobradorId||'');
  }
  COMP_TMP = '';
}
function elegirRenovacion(){
  if(!isAdmin() && rutaBloqueada()) return;   // la ruta solo registra con el día abierto
  const ps=DB.prestamos.filter(p=>puedeRenovar(p)).sort((a,b)=>nombreCliente(a.clienteId).localeCompare(nombreCliente(b.clienteId)));
  if(!ps.length) return toast('No tienes préstamos activos para renovar');
  openModal(`<h3>Solicitar renovación</h3><p class="muted" style="margin-top:-8px">Escoge el cliente que quiere renovar.</p>
  <div class="cobros-grid">${ps.map(p=>{const e=estadoPrestamo(p);return `<div class="card cobro" style="cursor:pointer;background:var(--panel-2)" onclick="modalRenovacion('${p.id}')">
    <div class="who">${ava(nombreCliente(p.clienteId))}<div style="flex:1"><b>${esc(nombreCliente(p.clienteId))}</b><div class="muted" style="font-size:12.5px">Préstamo de ${fmt(p.monto)}</div></div></div>
    <div class="cobro-nums" style="background:var(--panel)"><div><span>Cuota</span><b>${fmt(p.valorCuota)}</b></div><div><span>Ya pagó</span><b>${fmt(e.pagado)}</b></div><div><span>Debe en total</span><b style="color:var(--red)">${fmt(e.saldo)}</b></div></div></div>`;}).join('')}</div>
  <div class="actions"><button class="btn" onclick="closeModal()">Cancelar</button></div>`);
}
function marcarEntregada(id){
  if(!isAdmin() && rutaBloqueada()) return;   // la ruta solo registra con el día abierto
  const r=DB.renovaciones.find(x=>x.id===id); if(!r || r.estado!=='aprobada') return;
  openModal(`<h3>Entregar renovación · ${esc(nombreCliente(r.clienteId))}</h3>
  <p class="muted" style="margin-top:-8px">Valor a entregar: <b>${fmt(r.excedente)}</b></p>
  <div class="form">${htmlMedioEntrega()}</div>
  <div class="actions"><button class="btn" onclick="closeModal()">Cancelar</button><button class="btn pri" id="eOk">Ya entregué ${fmt(r.excedente)}</button></div>`);
  const medio = activarMedioEntrega();
  document.getElementById('eOk').onclick = async ()=>{
    const ent = await datosEntrega(medio()); if(!ent) return;
    const cambio = {estado:'entregada',entregadoPor:ME.uid,entregadoEn:Date.now(),...ent};
    S.update('renovaciones', id, cambio).then(()=>{}, e=>{
      // si la nube no lo dejó, se devuelve a "aprobada" para que pueda intentarlo otra vez
      const cur = DB.renovaciones.find(x=>x.id===id); if(cur){ cur.estado='aprobada'; delete cur.entregadoPor; delete cur.entregadoEn; delete cur.medioEntrega; delete cur.comprobanteEntrega; render(); }
      if(e && e.code==='permission-denied') avisar(ent.medioEntrega ? 'No se pudo guardar la entrega por transferencia: falta publicar las reglas nuevas de Firebase. Avísale a la oficina, o regístrala en efectivo.' : 'No tienes permiso para registrar esta entrega. Avísale a la oficina.');
      else falloNube(e); });
    Object.assign(DB.renovaciones.find(x=>x.id===id)||{}, cambio);
    if(ent.comprobanteEntrega) guardarComprobante(idCompRenov(id), r.nuevoPrestamoId||r.prestamoId, r.cobradorId||''); else COMP_TMP='';
    closeModal(); render(); toast('Entrega registrada');
  };
}
function tarjetaRenov(r){
  const cl=clienteById(r.clienteId)||{};
  const est={pendiente:'<span class="pill p-hoy">Esperando aprobación</span>',aprobada:'<span class="pill p-ok">Aprobada: entregar efectivo</span>',entregada:'<span class="pill p-pag">Entregada</span>',rechazada:'<span class="pill p-mora">Rechazada</span>'}[r.estado]||'';
  const debe = r.estado==='pendiente' ? (()=>{ const p=DB.prestamos.find(x=>x.id===r.prestamoId); return p?estadoPrestamo(p).saldo:r.saldoAlSolicitar; })() : r.saldoCancelado;
  return `<div class="card cobro">
    <div class="who">${ava(cl.nombre)}<div style="min-width:0;flex:1"><b>${esc(cl.nombre||'')}</b><div class="muted" style="font-size:12.5px">Renovación · ${esc(nombreUsuario(r.creadoPor))}</div></div>${est}</div>
    <div class="cobro-nums"><div><span>Nuevo préstamo</span><b>${fmt(r.monto)}</b></div><div><span>Debe</span><b>${fmt(debe)}</b></div><div><span>Entregar</span><b style="color:var(--green)">${fmt(r.monto-(debe||0))}</b></div></div>
    <div class="row"><span class="spacer"></span>
      ${r.estado==='pendiente'&&isAdmin()?`<button class="btn pri" onclick="modalRenovacion(null,'${r.id}')">Revisar</button>`:''}
      ${r.estado==='aprobada'&&(r.cobradorId===ME.uid||isAdmin())?`<button class="btn pri" onclick="marcarEntregada('${r.id}')">Entregar ${fmt(r.excedente)}</button>`:''}
      ${r.estado==='entregada'&&r.excedente>0.5?(r.medioEntrega==='transferencia'?`<span class="pill p-pag">Transferencia</span>${r.comprobanteEntrega?` <button class="btn sm ghost" onclick="verComprobante('${idCompRenov(r.id)}')">Ver comprobante</button>`:' <span class="muted" style="font-size:12px">sin comprobante</span>'}`:'<span class="pill p-ok">Efectivo</span>'):''}
    </div></div>`;
}
VIEWS.renovaciones = () => {
  const f=viewState.f||'activas';
  let rows=[...DB.renovaciones].filter(r=>pasaFiltroCob(r.cobradorId));
  if(f==='activas') rows=rows.filter(r=>r.estado==='pendiente'||r.estado==='aprobada');
  rows.sort((a,b)=>(b.creado||0)-(a.creado||0));
  const fb=(k,t)=>`<button class="btn sm ${f===k?'pri':''}" onclick="go('renovaciones',Object.assign({},viewState,{f:'${k}'}))">${t}</button>`;
  const aps = DB.aprobaciones.filter(a=>pasaFiltroCob(a.cobradorId)).filter(a=>f!=='activas'||a.estado==='pendiente').sort((a,b)=>(b.creado||0)-(a.creado||0));
  return `<div class="head"><div><h1>Aprobaciones</h1><p class="sub">Créditos nuevos que pasan el tope de la ruta y renovaciones. Al renovar, lo que debe el cliente se descuenta del préstamo nuevo y se entrega solo la diferencia.</p></div></div>
  ${aps.length?`<h2 style="margin:6px 0 12px">Créditos nuevos</h2><div class="cobros-grid" style="margin-bottom:22px">${aps.map(tarjetaAprobacion).join('')}</div><h2 style="margin:6px 0 12px">Renovaciones</h2>`:''}
  <div class="toolbar">${fb('activas','Por atender')}${fb('todas','Todas')}${filtroCobrador('renovaciones')}</div>
  ${rows.length?`<div class="cobros-grid">${rows.map(tarjetaRenov).join('')}</div>`:'<div class="card"><div class="empty">No hay renovaciones por atender.</div></div>'}`;
};
function bloqueRenovacionesCobrador(){
  const rs=DB.renovaciones.filter(r=>r.cobradorId===ME.uid && (r.estado==='pendiente'||r.estado==='aprobada'));
  const aps=DB.aprobaciones.filter(a=>a.cobradorId===ME.uid && (a.estado==='pendiente' || (a.fecha===todayStr())));
  return (aps.length?`<h2 style="margin:4px 0 12px">Créditos solicitados</h2><div class="cobros-grid" style="margin-bottom:22px">${aps.map(tarjetaAprobacion).join('')}</div>`:'')
    + (rs.length?`<h2 style="margin:4px 0 12px">Renovaciones</h2><div class="cobros-grid" style="margin-bottom:22px">${rs.map(tarjetaRenov).join('')}</div>`:'');
}

/* ---------- cuadre de caja por cobrador ---------- */
/* ---------- cuadre de cada ruta ----------
   Plata de la ruta = base recibida + cobrado − préstamos entregados por la ruta − renovaciones entregadas − lo devuelto a la oficina */
/* un crédito de la ruta sale de la caja el día en que se registró (si se anotó tarde con la fecha real,
   no cambia cuadres que ya se cerraron: se descuenta del cuadre del día en que se registró) */
const DIAS_CREDITO_ATRAS = 7;
const fechaCaja = p => p.creado ? (ymd(new Date(p.creado)) > p.fecha ? ymd(new Date(p.creado)) : p.fecha) : p.fecha;
/* arranque en 0 de una ruta: la base "Ajuste de arranque" más reciente. El cuadre cuenta desde el día siguiente a ella */
function arranqueRuta(uid){
  const a = DB.entregas.filter(x=>x.cobradorId===uid && x.tipo==='base' && /^Ajuste de arranque/.test(x.nota||'')).sort((x,y)=>y.fecha.localeCompare(x.fecha))[0];
  return a ? { id:a.id, desde: ymd(new Date(parseD(a.fecha).getTime()+864e5)), creado: Number(a.creado)||0 } : null;
}
function cuadreCobrador(uidC, fecha){
  const tot = a=>a.reduce((s,x)=>s+(Number(x.monto ?? x.valor)||0),0);
  const totR = a=>a.reduce((s,r)=>s+(Number(r.excedente)||0),0);
  const fRen = r=>r.entregadoEn ? ymd(new Date(r.entregadoEn)) : (r.fechaRenovacion||'');
  // si la ruta se empezó en 0, solo cuenta desde ese día (lo registrado después del ajuste con fecha anterior cuenta ese día)
  const arr = arranqueRuta(uidC);
  const desdeArr = l => !arr ? l : l.filter(x=>x.id!==arr.id).map(x=>(x.fecha||'')>=arr.desde ? x : ((Number(x.creado)||0)>=arr.creado ? Object.assign({}, x, {fecha:arr.desde}) : null)).filter(Boolean);
  // todo lo que pagan los clientes de la ruta entra en su cuadre, sin importar quién lo registró
  const mios = new Set(DB.prestamos.filter(p=>p.cobradorId===uidC).map(p=>p.id));
  const rutaDe = new Map(DB.prestamos.map(p=>[p.id, p.cobradorId||'']));
  const todosPagos = desdeArr(DB.pagos.filter(x=>efectivo(x) && (mios.has(x.prestamoId) || ((x.registradoPor||'')===uidC && !esRutaViva(rutaDe.get(x.prestamoId))))));
  const pagos = todosPagos.filter(enEfectivo), transf = todosPagos.filter(porTransferencia);
  const todasE = desdeArr(DB.entregas.filter(x=>x.cobradorId===uidC));
  const entregas = todasE.filter(x=>x.tipo!=='base'), bases = todasE.filter(x=>x.tipo==='base');
  const renov = DB.renovaciones.filter(r=>r.estado==='entregada' && r.entregadoPor===uidC && r.medioEntrega!=='transferencia' && (!arr || fRen(r)>=arr.desde));   // por transferencia no sale del efectivo
  const prest = desdeArr(DB.prestamos.filter(p=>p.fuente==='ruta' && p.cobradorId===uidC && !p.renovacionDe).map(p=>Object.assign({}, p, {fecha: fechaCaja(p)})));
  const mr = desdeArr(DB.movruta.filter(x=>x.cobradorId===uidC)), gastos = mr.filter(x=>x.tipo==='gasto'), ingresos = mr.filter(x=>x.tipo==='ingreso');
  const saldo = cond => tot(bases.filter(x=>cond(x.fecha))) + tot(pagos.filter(x=>cond(x.fecha))) - tot(entregas.filter(x=>cond(x.fecha)))
                      - totR(renov.filter(r=>cond(fRen(r)))) - tot(prest.filter(x=>cond(x.fecha)))
                      - tot(gastos.filter(x=>cond(x.fecha))) + tot(ingresos.filter(x=>cond(x.fecha)));
  const enMano = saldo(()=>true);
  const r = { cobradoTotal:tot(pagos), entregadoTotal:tot(entregas), basesTotal:tot(bases), desembolsado:totR(renov), prestadoTotal:tot(prest), enMano };
  if(fecha){
    const pDia=pagos.filter(x=>x.fecha===fecha), eDia=entregas.filter(x=>x.fecha===fecha), bDia=bases.filter(x=>x.fecha===fecha);
    const rDia=renov.filter(x=>fRen(x)===fecha), prDia=prest.filter(x=>x.fecha===fecha);
    const tDia = transf.filter(x=>x.fecha===fecha);
    Object.assign(r, { pagosDia:todosPagos.filter(x=>x.fecha===fecha), nPagosDia:pDia.length, cobradoDia:tot(pDia), transfDia:tot(tDia), nTransfDia:tDia.length, entregasDia:eDia, entregadoDia:tot(eDia), basesDia:bDia, baseDia:tot(bDia),
      desembolsadoDia:totR(rDia), prestamosDia:prDia, prestadoDia:tot(prDia),
      gastosDia:tot(gastos.filter(x=>x.fecha===fecha)), ingresosDia:tot(ingresos.filter(x=>x.fecha===fecha)),
      saldoInicial:saldo(f=>!!f && f<fecha), saldoFinal:saldo(f=>!!f && f<=fecha) });
  } else Object.assign(r, { pagosDia:[], nPagosDia:0, cobradoDia:0, entregasDia:[], entregadoDia:0, basesDia:[], baseDia:0, desembolsadoDia:0, prestamosDia:[], prestadoDia:0, gastosDia:0, ingresosDia:0, transfDia:0, nTransfDia:0 });
  return r;
}
VIEWS.cuadre = () => {
  const fecha = viewState.fecha || todayStr();
  const hoy = fecha===todayStr();
  const fechaInput = `<input type="date" class="input" style="width:auto" value="${fecha}" onchange="go('cuadre',Object.assign({},viewState,{fecha:this.value}))">`;
  if(!isAdmin()){
    const c = cuadreCobrador(ME.uid, fecha);
    const salidas = c.prestadoDia + c.desembolsadoDia;
    return `
    <div class="head"><div><h1>Cuadre de ${esc(nombreRuta(ME.uid))}</h1><p class="sub">Con cuánto abriste, lo que cobraste, lo que prestaste y lo que entregaste.</p></div>${fechaInput}</div>
    <div class="card pad cuadre-ruta" style="margin-bottom:16px">
      <div class="cr-fila"><span>Saldo con que abrió ${hoy?'hoy':'ese día'}</span><b>${fmt(c.saldoInicial)}</b></div>
      <div class="cr-fila mas"><span>+ Base recibida de la oficina</span><b>${fmt(c.baseDia)}</b></div>
      <div class="cr-fila mas"><span>+ Cobrado en efectivo (${c.nPagosDia})</span><b>${fmt(c.cobradoDia)}</b></div>
      ${c.ingresosDia?`<div class="cr-fila mas"><span>+ Otros ingresos</span><b>${fmt(c.ingresosDia)}</b></div>`:''}
      <div class="cr-fila menos"><span>− Préstamos y renovaciones entregados${btnCreditosDia(ME.uid, fecha)}</span><b>${fmt(salidas)}</b></div>
      <div class="cr-fila menos"><span>− Gastos de la ruta${btnGastosDia(ME.uid, fecha)}</span><b>${fmt(c.gastosDia)}</b></div>
      <div class="cr-fila menos"><span>− Entregado a la oficina</span><b>${fmt(c.entregadoDia)}</b></div>
      <div class="cr-fila total"><span>Debes tener en efectivo</span><b>${fmt(c.saldoFinal)}</b></div>
      <div class="cr-fila transf"><span>Cobrado por transferencia (${c.nTransfDia}) · va a la cuenta, no a tu mano</span><b>${fmt(c.transfDia)}</b></div>
      ${(()=>{ const ci=cierreDe(ME.uid, fecha); return ci ? `<div class="banner" style="margin:14px 0 0">Ruta cerrada a las ${new Date(ci.cerradoEn).toLocaleTimeString('es-CO',{hour:'numeric',minute:'2-digit'})}.<span class="spacer"></span><button class="btn sm" onclick="modalCierre(ME.uid,'${fecha}')">Ver cierre</button></div>`
        : hoy ? (aperturaDe(ME.uid, fecha) ? `<div class="row" style="margin-top:14px"><button class="btn sm" onclick="modalGastoRuta('gasto')">+ Gasto</button><button class="btn sm" onclick="modalGastoRuta('ingreso')">+ Ingreso</button><span class="spacer"></span><button class="btn sm pri" onclick="cerrarMiRuta()">Cerrar ruta del día</button></div>`
          : `<div class="row" style="margin-top:14px"><span class="muted">La ruta de hoy está sin abrir.</span><span class="spacer"></span><button class="btn sm pri" onclick="abrirMiRuta()">Abrir ruta de hoy</button></div>`) : ''; })()}
    </div>
    ${tablaMovRuta(ME.uid, fecha)}
    ${tablaPagosDia(c.pagosDia, true)}
    ${historialCuadres()}`;
  }
  const filas = cobradores().map(u=>({u,c:cuadreCobrador(u.id,fecha)}));
  const yo = cuadreCobrador(ME.uid, fecha);
  const tot = k=>filas.reduce((s,f)=>s+(f.c[k]||0),0);
  const todosPagos = DB.pagos.filter(x=>x.fecha===fecha && efectivo(x));
  return `
  <div class="head"><div><h1>Cuadre de rutas</h1><p class="sub">Cada ruta abre con una base, cobra, presta y te entrega. Aquí ves cuánto debe tener cada una.</p></div><div class="row">${fechaInput}<button class="btn" onclick="modalResumenDia('${fecha}')">Enviar resumen</button></div></div>
  <div class="kpis">
    <div class="kpi sky"><div class="l">Bases entregadas ${hoy?'hoy':'ese día'}</div><div class="v">${fmt(tot('baseDia'))}</div></div>
    <div class="kpi hl"><div class="l">Cobrado ${hoy?'hoy':'ese día'}</div><div class="v">${fmt(todosPagos.reduce((s,x)=>s+x.monto,0))}</div><div class="n">Efectivo ${fmt(todosPagos.filter(enEfectivo).reduce((s,x)=>s+x.monto,0))} · Transferencia ${fmt(todosPagos.filter(porTransferencia).reduce((s,x)=>s+x.monto,0))}</div></div>
    <div class="kpi cream"><div class="l">Plata en las rutas</div><div class="v">${fmt(tot('saldoFinal'))}</div><div class="n">Al cierre del ${fdate(fecha)}</div></div>
  </div>
  ${filas.length?`<div class="cuadre-grid">${filas.map(({u,c})=>`<div class="card pad cuadre-ruta">
    <div class="row" style="margin-bottom:10px">${ava(u.nombre)}<div style="min-width:0;flex:1"><b>${esc(rutaDe(u))}</b><div class="muted" style="font-size:12px">${esc(u.nombre)}</div></div></div>
    ${(()=>{ const k=capitalRuta(u.id); return k.tiene?`<div class="capruta" style="margin-bottom:8px"><div><span>Capital</span><b>${fmt(k.asignado)}</b>${capImpNota(k)}</div><div><span>En la calle</span><b>${fmt(k.enCalle)}</b></div><div><span>Disponible</span><b style="color:${k.disponible<0?'var(--red)':'var(--green)'}">${fmt(k.disponible)}</b></div></div>`:''; })()}
    <div class="cr-fila"><span>Abrió con</span><b>${fmt(c.saldoInicial)}</b></div>
    <div class="cr-fila mas"><span>+ Base</span><b>${fmt(c.baseDia)}</b></div>
    <div class="cr-fila mas"><span>+ Cobrado en efectivo (${c.nPagosDia})</span><b>${fmt(c.cobradoDia)}</b></div>
    ${c.ingresosDia?`<div class="cr-fila mas"><span>+ Otros ingresos</span><b>${fmt(c.ingresosDia)}</b></div>`:''}
    <div class="cr-fila menos"><span>− Prestado / renovaciones${btnCreditosDia(u.id, fecha)}</span><b>${fmt(c.prestadoDia + c.desembolsadoDia)}</b></div>
    <div class="cr-fila menos"><span>− Gastos de la ruta${btnGastosDia(u.id, fecha)}</span><b>${fmt(c.gastosDia)}</b></div>
    <div class="cr-fila menos"><span>− Entregó a la oficina</span><b>${fmt(c.entregadoDia)}</b></div>
    <div class="cr-fila total"><span>Debe tener en efectivo</span><b style="color:${c.saldoFinal>0.5?'var(--amber)':'inherit'}">${fmt(c.saldoFinal)}</b></div>
    <div class="cr-fila transf"><span>Por transferencia (${c.nTransfDia})</span><b>${fmt(c.transfDia)}</b></div>
    ${(()=>{ const ci=cierreDe(u.id, fecha); return ci ? `<div class="row" style="margin-top:10px"><span class="pill p-ok">Cerrada ${new Date(ci.cerradoEn).toLocaleTimeString('es-CO',{hour:'numeric',minute:'2-digit'})}</span><span class="spacer"></span><button class="btn sm pri" onclick="modalCierre('${u.id}','${fecha}')">Ver cierre</button><button class="btn sm" onclick="reabrirRuta('${u.id}','${fecha}')">Reabrir</button></div>`
      : aperturaDe(u.id, fecha) ? `<div class="row" style="margin-top:10px"><span class="pill p-hoy">Abierta ${new Date(aperturaDe(u.id, fecha).abiertaEn).toLocaleTimeString('es-CO',{hour:'numeric',minute:'2-digit'})}</span><span class="spacer"></span><button class="btn sm" onclick="modalCierre('${u.id}','${fecha}')">Ver el día</button><button class="btn sm ghost" onclick="cerrarRutaOficina('${u.id}','${fecha}')">Cerrar</button></div>`
      : `<div class="row" style="margin-top:10px"><span class="pill p-mora">Sin abrir</span><span class="spacer"></span><button class="btn sm ghost" onclick="abrirMiRuta('${u.id}','${fecha}')">Abrir</button></div>`; })()}
    ${isAdmin()&&c.saldoInicial<-0.5?`<div class="banner" style="margin:10px 0 0;display:block;font-size:12.5px">La ruta abrió en negativo por los créditos y pagos viejos que se cargaron. <button class="btn sm pri" style="margin-top:6px" onclick="arrancarRutaEnCero('${u.id}','${fecha}')">Empezar la ruta en 0 este día</button></div>`:''}
    <div class="row" style="margin-top:10px"><button class="btn sm" onclick="modalBase('${u.id}','${fecha}')">Asignar base</button><button class="btn sm" onclick="modalGastoRuta('gasto','${u.id}','${fecha}')">+ Gasto</button><button class="btn sm" onclick="modalGastoRuta('ingreso','${u.id}','${fecha}')">+ Ingreso</button><button class="btn sm ghost" onclick="modalNota('${u.id}')">Nota</button><span class="spacer"></span><button class="btn sm pri" onclick="modalEntrega('${u.id}','${fecha}')">Recibir plata</button></div>
  </div>`).join('')}</div>`:`<div class="card"><div class="empty">Aún no tienes rutas. Solicítalas en Usuarios.</div></div>`}
  ${(()=>{const es=DB.entregas.filter(x=>x.fecha===fecha); return es.length?`<div class="card pad" style="margin:16px 0"><h2>Bases y entregas de ese día</h2><div class="tablewrap"><table><tbody>${es.map(x=>`<tr><td>${x.tipo==='base'?'<span class="pill p-pag">Base</span>':'<span class="pill p-ok">Entrega</span>'}</td><td>${esc(nombreRuta(x.cobradorId))}</td><td>${esc(x.nota||'')}</td><td class="num">${fmt(x.valor)}</td><td class="muted">${esc(nombreUsuario(x.creadoPor))}</td><td class="right">${isCeo()?`<button class="btn sm danger" onclick="borrarEntrega('${x.id}')">Borrar</button>`:''}</td></tr>`).join('')}</tbody></table></div></div>`:'<div style="height:16px"></div>';})()}
  ${historialCuadres()}
  ${tablaPagosDia(todosPagos,true)}`;
};
/* ---------- créditos y renovaciones que la ruta entregó ese día (detalle del cuadre) ---------- */
function creditosDia(uid, fecha){
  const fRen = r=>r.entregadoEn ? ymd(new Date(r.entregadoEn)) : (r.fechaRenovacion||'');
  const nuevos = DB.prestamos.filter(p=>p.fuente==='ruta' && p.cobradorId===uid && !p.renovacionDe && fechaCaja(p)===fecha);
  const renov = DB.renovaciones.filter(r=>r.estado==='entregada' && r.entregadoPor===uid && fRen(r)===fecha);
  return {nuevos, renov};
}
function btnCreditosDia(uid, fecha){
  const {nuevos, renov} = creditosDia(uid, fecha), n = nuevos.length + renov.length;
  return n ? ` <span class="muted">(${n})</span> <button class="btn sm ghost" style="padding:2px 10px" onclick="modalCreditosDia('${uid}','${fecha}')">Ver</button>` : '';
}
function modalCreditosDia(uid, fecha){
  const {nuevos, renov} = creditosDia(uid, fecha);
  const totN = nuevos.reduce((s,p)=>s+p.monto,0), totR = renov.filter(r=>r.medioEntrega!=='transferencia').reduce((s,r)=>s+(Number(r.excedente)||0),0);
  const hora = t => t ? new Date(t).toLocaleTimeString('es-CO',{hour:'numeric',minute:'2-digit'}) : '';
  openModal(`<div class="row" style="margin-bottom:6px"><h3 style="margin:0">Créditos de ${esc(nombreRuta(uid))} · ${fdate(fecha)}</h3><span class="spacer"></span><button class="btn sm ghost" onclick="closeModal()">✕</button></div>
  <p class="muted" style="margin:0 0 12px">Lo que la ruta prestó y renovó con su plata ese día. Toca uno para ver el crédito.</p>
  <h2 style="font-size:16px;margin:4px 0 8px">Créditos nuevos <span class="muted" style="font-weight:500">· ${nuevos.length} · ${fmt(totN)}</span></h2>
  ${nuevos.length?`<div class="tablewrap"><table><tbody>${nuevos.map(p=>`<tr class="click" onclick="closeModal();modalDetalle('${p.id}')">
    <td><div class="who">${ava(nombreCliente(p.clienteId))}<div><b>${esc(nombreCliente(p.clienteId))}</b><div class="muted" style="font-size:12px">${hora(p.creado)} · ${p.cuotas} cuotas ${p.periodo.toLowerCase()} de ${fmt(p.valorCuota)}${textoDiaPago(p)}${p.fecha!==fecha?` · <b>crédito del ${fdate(p.fecha)}</b>, registrado tarde`:''}</div></div></div></td>
    <td class="num"><b>${fmt(p.monto)}</b></td></tr>`).join('')}</tbody></table></div>`:'<p class="muted" style="margin:0 0 8px">No hizo créditos nuevos ese día.</p>'}
  <h2 style="font-size:16px;margin:16px 0 8px">Renovaciones entregadas <span class="muted" style="font-weight:500">· ${renov.length}</span></h2>
  ${renov.length?`<div class="tablewrap"><table><thead><tr><th>Cliente</th><th class="num">Nuevo crédito</th><th class="num">Debía</th><th class="num">Entregó</th></tr></thead><tbody>${renov.map(r=>`<tr class="click" onclick="closeModal();modalDetalle('${r.nuevoPrestamoId||r.prestamoId}')">
    <td><div class="who">${ava(nombreCliente(r.clienteId))}<div><b>${esc(nombreCliente(r.clienteId))}</b><div style="margin-top:3px">${r.medioEntrega==='transferencia'?`<span class="pill p-pag">Transferencia</span>${r.comprobanteEntrega?` <button class="btn sm ghost" onclick="event.stopPropagation();verComprobante('${idCompRenov(r.id)}')">Ver comprobante</button>`:''}`:'<span class="pill p-ok">Efectivo</span>'} <span class="muted" style="font-size:12px">${hora(r.entregadoEn)}</span></div></div></div></td>
    <td class="num">${fmt(r.monto)}</td><td class="num">${fmt(r.saldoCancelado||0)}</td><td class="num"><b>${fmt(r.excedente||0)}</b></td></tr>`).join('')}</tbody></table></div>`:'<p class="muted" style="margin:0">No entregó renovaciones ese día.</p>'}
  <div class="calcbox" style="margin-top:14px"><div><div class="l">Salió del efectivo de la ruta</div><div class="v">${fmt(totN + totR)}</div></div>
    ${renov.some(r=>r.medioEntrega==='transferencia')?`<div><div class="l">Por transferencia (no sale del efectivo)</div><div class="v">${fmt(renov.filter(r=>r.medioEntrega==='transferencia').reduce((s,r)=>s+(Number(r.excedente)||0),0))}</div></div>`:''}</div>
  <div class="actions"><button class="btn" onclick="closeModal()">Cerrar</button></div>`, true);
}
/* ---------- gastos (e ingresos) de la ruta ese día: en qué se fue la plata ---------- */
function gastosDia(uid, fecha){
  const mr = DB.movruta.filter(x=>x.cobradorId===uid && x.fecha===fecha).sort((a,b)=>(a.creado||0)-(b.creado||0));
  const ofi = (DB.salidas||[]).filter(x=>x.cobradorId===uid && x.fecha===fecha);    // los que la oficina le cargó a la ruta (solo los ve el dueño)
  return { gastos: mr.filter(x=>x.tipo==='gasto'), ingresos: mr.filter(x=>x.tipo==='ingreso'), ofi };
}
function btnGastosDia(uid, fecha){
  const g = gastosDia(uid, fecha), n = g.gastos.length + g.ingresos.length + g.ofi.length;
  return n ? ` <span class="muted">(${g.gastos.length})</span> <button class="btn sm ghost" style="padding:2px 10px" onclick="modalGastosDia('${uid}','${fecha}')">Ver</button>` : '';
}
function modalGastosDia(uid, fecha){
  const g = gastosDia(uid, fecha);
  const hora = t => t ? new Date(t).toLocaleTimeString('es-CO',{hour:'numeric',minute:'2-digit'}) : '';
  const tot = l => l.reduce((s,x)=>s+(Number(x.valor)||0),0);
  const tabla = (l, borrar) => `<div class="tablewrap"><table><tbody>${l.map(x=>`<tr><td><b>${esc(x.concepto||'')}</b>${x.nota?`<div class="muted" style="font-size:12px">${esc(x.nota)}</div>`:''}<div class="muted" style="font-size:12px">${hora(x.creado)}${x.creadoPor?' · '+esc(nombreUsuario(x.creadoPor)):''}${x.sinGps?' · sin GPS':''}</div></td>
    <td class="num"><b>${fmt(x.valor)}</b></td>${borrar&&isCeo()?`<td class="right"><button class="btn sm danger" onclick="closeModal();borrarMovRuta('${x.id}')">Borrar</button></td>`:''}</tr>`).join('')}</tbody></table></div>`;
  // por concepto, para ver de un vistazo en qué se gasta más
  const porConcepto = {}; for(const x of g.gastos) porConcepto[x.concepto||'Otro'] = (porConcepto[x.concepto||'Otro']||0) + (Number(x.valor)||0);
  openModal(`<div class="row" style="margin-bottom:6px"><h3 style="margin:0">Gastos de ${esc(nombreRuta(uid))} · ${fdate(fecha)}</h3><span class="spacer"></span><button class="btn sm ghost" onclick="closeModal()">✕</button></div>
  <h2 style="font-size:16px;margin:4px 0 8px">Gastos <span class="muted" style="font-weight:500">· ${g.gastos.length} · ${fmt(tot(g.gastos))}</span></h2>
  ${g.gastos.length ? `${Object.keys(porConcepto).length>1?`<div class="row" style="gap:6px;margin-bottom:8px">${Object.entries(porConcepto).sort((a,b)=>b[1]-a[1]).map(([k,v])=>`<span class="pill p-mora">${esc(k)}: ${fmt(v)}</span>`).join('')}</div>`:''}${tabla(g.gastos, true)}` : '<p class="muted" style="margin:0">No registró gastos ese día.</p>'}
  ${g.ingresos.length ? `<h2 style="font-size:16px;margin:16px 0 8px">Otros ingresos <span class="muted" style="font-weight:500">· ${fmt(tot(g.ingresos))}</span></h2>${tabla(g.ingresos, true)}` : ''}
  ${g.ofi.length ? `<h2 style="font-size:16px;margin:16px 0 8px">Gastos que la oficina le cargó a la ruta <span class="muted" style="font-weight:500">· ${fmt(tot(g.ofi))}</span></h2><p class="muted" style="margin:-4px 0 8px;font-size:12.5px">Cuentan en la caja de la ruta, pero no salieron del efectivo del cobrador.</p>${tabla(g.ofi, false)}` : ''}
  <div class="actions"><button class="btn" onclick="closeModal()">Cerrar</button></div>`, true);
}
function tablaPagosDia(pagos, conCobrador){
  if(!pagos.length) return `<div class="card"><div class="empty">No hay pagos registrados ese día.</div></div>`;
  return `<div class="card pad"><h2>Pagos del día</h2><div class="tablewrap"><table><thead><tr><th>Cliente</th>${conCobrador?'<th>Registró</th>':''}<th>Cómo pagó</th><th>Nota</th><th class="num">Valor</th></tr></thead><tbody>
  ${[...pagos].sort((a,b)=>(b.creado||0)-(a.creado||0)).map(x=>{const p=DB.prestamos.find(y=>y.id===x.prestamoId)||{}; return `<tr><td><div class="who">${ava(nombreCliente(p.clienteId))}${esc(nombreCliente(p.clienteId))}</div></td>${conCobrador?`<td>${esc(nombreUsuario(x.registradoPor))}</td>`:''}<td style="white-space:nowrap">${etiquetaMedio(x)}</td><td class="muted">${esc(x.nota||'')}</td><td class="num"><b>${fmt(x.monto)}</b></td></tr>`;}).join('')}
  </tbody></table></div></div>`;
}
function modalEntrega(cobradorId, fecha){ modalMovRuta(cobradorId, fecha, 'entrega'); }
/* la ruta abre en negativo cuando se cargaron créditos y pagos viejos: se guarda una base de ajuste el día anterior
   para que ese día abra en 0 y solo cuente lo de ese día en adelante (se ve en el cuadre y se puede borrar) */
async function arrancarRutaEnCero(uid, fecha){
  if(!isAdmin()) return;
  const c = cuadreCobrador(uid, fecha), v = Math.round(-c.saldoInicial);
  if(v < 1) return toast('La ruta no abrió en negativo ese día');
  if(!await confirmar(`${nombreRuta(uid)} abrió el ${fdate(fecha)} con ${fmt(c.saldoInicial)} por los créditos y pagos viejos que se cargaron.\n\nSe guarda una base de ajuste de ${fmt(v)} el día anterior y la ruta abre ese día en $ 0. Desde ahí solo cuenta lo que se cobre, preste y gaste ese día en adelante (queda debiendo ${fmt(c.saldoFinal + v)} en efectivo).\n\nSi te equivocas, borra el ajuste en las bases del cuadre del día anterior.`, {ok:'Empezar en 0'})) return;
  const dia = ymd(new Date(parseD(fecha).getTime() - 864e5));
  dbAdd('entregas', {cobradorId: uid, fecha: dia, valor: v, tipo: 'base', nota: `Ajuste de arranque: la ruta empieza en 0 el ${fdate(fecha)}`});
  render(); toast(`${nombreRuta(uid)} abre en 0 el ${fdate(fecha)}`);
}
function modalBase(cobradorId, fecha){ modalMovRuta(cobradorId, fecha, 'base'); }
function modalMovRuta(cobradorId, fecha, tipo){
  const c=cuadreCobrador(cobradorId), base = tipo==='base';
  openModal(`<h3>${base?'Asignar base a':'Recibir plata de'} ${esc(nombreRuta(cobradorId))}</h3>
  <p class="muted" style="margin-top:-8px">${base?'Es la plata con la que la ruta sale a trabajar (para prestar y dar vueltas). Se suma a lo que debe tener la ruta.':`La ruta tiene en la mano ${fmt(c.enMano)}. Si recibes todo, la ruta queda en ${fmt(0)} y mañana sale solo con la base que le asignes.`}</p>
  <div class="form">
    <label class="f">Fecha<input type="date" class="input" id="eFec" value="${fecha||todayStr()}"></label>
    <label class="f">${base?'Valor de la base':'Valor recibido'}<input class="input" id="eVal" inputmode="numeric" value="${!base&&c.enMano>0?fmtIn(c.enMano):''}"></label>
    <label class="f full">Nota<input class="input" id="eNot" placeholder="Opcional"></label>
  </div>
  ${base?'':`<div class="calcbox" style="margin-top:10px"><div><div class="l">La ruta queda con</div><div class="v" id="eQueda">${fmt(0)}</div></div></div>`}
  <div class="actions"><button class="btn" onclick="closeModal()">Cancelar</button>${base?'':`<button class="btn" type="button" onclick="document.getElementById('eVal').value=fmtIn(${Math.max(0,c.enMano)});document.getElementById('eVal').dispatchEvent(new Event('input'))">Recibir todo (dejar en 0)</button>`}<button class="btn pri" id="eSave">${base?'Asignar base':'Guardar entrega'}</button></div>`);
  const val=document.getElementById('eVal'); val.addEventListener('blur',()=>{ const n=num(val.value); if(n) val.value=fmtIn(n); });
  const queda=()=>{ const q=document.getElementById('eQueda'); if(q){ const r=c.enMano-num(val.value); q.textContent=fmt(r); q.style.color=Math.abs(r)<0.5?'var(--green)':'inherit'; } };
  val.addEventListener('input',queda); queda();
  document.getElementById('eSave').onclick=()=>{
    const v=num(val.value); if(v<=0) return toast('Escribe el valor');
    const d={cobradorId,fecha:document.getElementById('eFec').value||todayStr(),valor:v,nota:document.getElementById('eNot').value.trim()};
    if(base) d.tipo='base';
    dbAdd('entregas',d);
    closeModal(); render(); toast(base?'Base asignada':'Entrega registrada');
  };
}
async function borrarEntrega(id){ if(!await confirmar('¿Borrar esta entrega?')) return; dbDel('entregas',id); render(); }

/* ---------- respaldo / exportar ---------- */
async function descargar(nombre, contenido, tipo){
  if(isNative() && window.CapPlugins){
    try{
      const {Filesystem, Share, Directory, Encoding} = window.CapPlugins;
      const r = await Filesystem.writeFile({path:nombre, data:contenido, directory:Directory.Cache, encoding:Encoding.UTF8});
      await Share.share({title:nombre, url:r.uri});
      return;
    }catch(e){ if(String(e).includes('cancel')) return; toast('No se pudo compartir el archivo'); return; }
  }
  const b=new Blob([contenido],{type:tipo}); const a=document.createElement('a');
  a.href=URL.createObjectURL(b); a.download=nombre; document.body.appendChild(a); a.click(); a.remove(); setTimeout(()=>URL.revokeObjectURL(a.href),1000);
}
/* copia automática: cuando el dueño abre Kuota y ya toca, se descarga sola la copia (.json) en este equipo */
const COPIA_K = () => 'kuota_copia_'+(ME?ME.empresaId:'');
function cfgCopia(){ try{ return JSON.parse(lsGet(COPIA_K())||'{}')||{}; }catch(e){ return {}; } }
function marcarCopia(){ const c=cfgCopia(); c.ultima=todayStr(); lsSet(COPIA_K(), JSON.stringify(c)); if(view==='ajustes') render(); }
function bloqueCopiaAuto(){
  const c=cfgCopia(), f=c.frec||'no';
  return `<div class="f full" style="margin:6px 0 4px"><span>Copia automática en este ${isNative()?'celular':'computador'}</span>
    <div class="row" style="align-items:center"><select class="input" style="width:auto" onchange="const c=cfgCopia();c.frec=this.value;lsSet(COPIA_K(),JSON.stringify(c));toast(this.value==='no'?'Copia automática apagada':'Copia automática activada');render()">
      <option value="no" ${f==='no'?'selected':''}>Apagada</option><option value="diaria" ${f==='diaria'?'selected':''}>Todos los días</option><option value="semanal" ${f==='semanal'?'selected':''}>Cada semana</option></select>
      <span class="muted" style="font-size:13px">Última copia: ${c.ultima?fdate(c.ultima):'nunca'}</span></div>
    <div class="muted" style="font-size:12px;margin-top:4px">Cuando abras Kuota y ya toque, la copia se descarga sola${isNative()?' (te sale para guardarla o compartirla)':' en la carpeta de Descargas'}. Además, todo queda guardado en la nube.</div></div>`;
}
function revisarCopiaAuto(){
  if(!isCeo() || (ME && ME.soporte)) return;
  const c=cfgCopia(); if(!c.frec || c.frec==='no') return;
  const dias = c.frec==='diaria' ? 1 : 7;
  if(c.ultima && (parseD(todayStr())-parseD(c.ultima))/864e5 < dias) return;
  if(!DB.clientes.length && !DB.prestamos.length) return;
  descargarRespaldo(); marcarCopia(); toast('Copia automática de tu información descargada');
}
function descargarRespaldo(){
  const d={...DB}; delete d.users;
  descargar(`respaldo_prestamos_${todayStr()}.json`, JSON.stringify(d,null,1),'application/json');
}
function importar(file){
  if(!file) return;
  const r=new FileReader();
  r.onload=async ()=>{
    let d; try{ d=JSON.parse(r.result); if(!d.prestamos||!d.clientes) throw 0; }catch(e){ return toast('El archivo no es una copia válida'); }
    if(!await confirmar(`Se van a subir a la nube ${d.clientes.length} clientes, ${d.prestamos.length} préstamos y ${(d.pagos||[]).length} pagos de la copia. Lo que ya está en la nube se conserva. ¿Continuar?`)) return;
    const ops=[];
    for(const col of ['clientes','prestamos','pagos','salidas','capital','ingresos']) for(const x of (d[col]||[])){
      const o={...x, cobradorId:x.cobradorId||'', creadoPor:ME.uid, creado:x.creado||Date.now()};
      if(col==='pagos'){ o.registradoPor=x.registradoPor||ME.uid; }
      ops.push({col,id:x.id||S.newId(col),data:o});
    }
    if(d.config && await confirmar('¿También quieres usar el capital inicial y los ajustes de la copia?')){ DB.config=migrateConfig(d.config); cfgSave(); }
    toast('Subiendo información…');
    try{ await S.batchSet(ops); toast('Copia subida a la nube'); }catch(e){ falloNube(e); }
  };
  r.readAsText(file);
}

/* ---------- arranque: login y sincronización ---------- */
function pantalla(html){
  document.getElementById('appShell').style.display='none';
  const l=document.getElementById('login'); l.style.display='flex'; l.innerHTML=`<div class="login-card card">${html}</div>`;
}
function verLogin(msg){
  pantalla(`<img src="logo_dark.png" class="login-brand" alt="Kuota"><p class="sub">Control de préstamos y cobros. Entra con tu usuario.</p>
    ${msg?`<div class="banner">${esc(msg)}</div>`:''}
    <form id="fLogin" class="form" style="grid-template-columns:1fr">
      <label class="f">Correo<input class="input" id="lMail" type="email" autocomplete="username" required></label>
      <label class="f">Contraseña<input class="input" id="lPass" type="password" autocomplete="current-password" required></label>
      <button class="btn pri" style="justify-content:center;padding:12px" id="lBtn">Entrar</button>
    </form>
    <p style="text-align:center;margin:14px 0 0"><button class="btn ghost sm" id="lOlvido">Olvidé mi contraseña</button></p>`);
  document.getElementById('fLogin').onsubmit=async e=>{
    e.preventDefault(); const b=document.getElementById('lBtn'); b.disabled=true; b.textContent='Entrando…';
    try{ await S.login(document.getElementById('lMail').value.trim(), document.getElementById('lPass').value); }
    catch(err){ b.disabled=false; b.textContent='Entrar';
      toast(/invalid|wrong|not-found|credential/.test(err.code||'')?'Correo o contraseña incorrectos':err.code==='auth/too-many-requests'?'Demasiados intentos, espera un momento':err.code==='auth/network-request-failed'?'Sin conexión a internet':'No se pudo entrar'); }
  };
  document.getElementById('lOlvido').onclick=()=>{
    const m=document.getElementById('lMail').value.trim(); if(!m) return toast('Escribe tu correo primero');
    S.resetPassword(m).then(()=>toast('Te enviamos un correo para cambiar la contraseña')).catch(()=>toast('No se pudo enviar el correo'));
  };
}
let EMPRESA=null, KUOTA={}, FACTURAS=[], unsubEmp=[], datosActivos=false;
function detenerTodo(){
  if(typeof pararRastreo==='function'){ if(pararRastreo() && ME) enviarUbic({activo:false, t:Date.now()}); dejarDeEscuchar(); }
  if(typeof dejarEquipos==='function') dejarEquipos();
  if(unsub) unsub(); unsub=null; unsubEmp.forEach(u=>u()); unsubEmp=[]; datosActivos=false;
}
function iniciarSesion(prof){
  if(ME && ME.uid===prof.uid && unsubEmp.length) return;
  detenerTodo();
  ME = prof; DB = emptyDB(); EMPRESA=null; FACTURAS=[];
  if(!ME.empresaId){ pantalla(`<img src="logo_dark.png" class="login-brand" alt="Kuota"><h1 style="font-size:22px">Tu usuario no tiene un negocio asignado</h1><p class="sub">Comunícate con Kuota.</p><p style="text-align:center"><button class="btn" onclick="cerrarSesion()">Cerrar sesión</button></p>`); return; }
  if(ME.suspendido===true && ME.activo!==false){ pantalla(`<img src="logo_dark.png" class="login-brand" alt="Kuota"><h1 style="font-size:22px">Tu acceso está suspendido</h1><p class="sub">El dueño del negocio pausó tu acceso. Tu información está guardada; pídele que lo reactive.</p><p style="text-align:center"><button class="btn" onclick="cerrarSesion()">Cerrar sesión</button></p>`); return; }
  if(ME.activo===false){ pantalla(`<img src="logo_dark.png" class="login-brand" alt="Kuota"><h1 style="font-size:22px">${ME.estado==='pendiente'?'Tu usuario está pendiente de activación':'Tu usuario está desactivado'}</h1><p class="sub">${ME.estado==='pendiente'?'Kuota lo activará en cuanto el negocio confirme el pago.':'Habla con el dueño del negocio.'}</p><p style="text-align:center"><button class="btn" onclick="cerrarSesion()">Cerrar sesión</button></p>`); return; }
  S.setEmpresa(ME.empresaId);
  unsubEmp.push(S.watchKuota(k=>{ KUOTA=sanearDoc(k||{}); }));
  if(ME.rol==='ceo') unsubEmp.push(S.watchFacturas(ME.empresaId, f=>{ FACTURAS=sanearLista('facturacion',f); if(view==='suscripcion') scheduleRender(); }));
  unsubEmp.push(S.watchEmpresa(ME.empresaId, emp=>{
    EMPRESA = emp ? sanearDoc(emp) : emp;
    const st = estadoSuscripcion(emp);
    const ok = st.estado==='activa' || st.estado==='gracia';
    if(!ok){ if(unsub){unsub();unsub=null;} datosActivos=false; pantallaBloqueo(); return; }
    if(!datosActivos){ if(ME.rol==='cobrador' && EQUIPO_ESTADO!=='ok'){ if(EQUIPO_ESTADO!=='bloqueado') revisarEquipoYArrancar(); } else arrancarDatos(); } else { scheduleRender(); setTimeout(()=>subirPendientes(), 3000); }
  }, err=>{ console.error(err); pantalla(`<img src="logo_dark.png" class="login-brand" alt="Kuota"><h1 style="font-size:22px">No se pudo cargar tu negocio</h1><p class="sub">Revisa tu conexión o comunícate con Kuota.</p><p style="text-align:center"><button class="btn" onclick="cerrarSesion()">Cerrar sesión</button></p>`); }));
}
function arrancarDatos(){
  datosActivos=true;
  document.getElementById('login').style.display='none';
  document.getElementById('appShell').style.display='';
  view = isCeo() ? 'panel' : 'cobros'; viewState={};
  if(typeof reiniciarNotif==='function') reiniciarNotif();
  unsub = S.subscribe(ME, (col, data)=>{
    if(col==='config'){
      const fin={}; for(const k of CAMPOS_FINANZAS) if(k in DB.config && DB.config[k]!==undefined) fin[k]=DB.config[k];
      DB.config = Object.assign(migrateConfig(data), fin);
      // datos antiguos: el capital estaba en la configuración general; se pasa a la parte privada del CEO
      if(isCeo() && CAMPOS_FINANZAS.some(k=>k in data)) setTimeout(cfgSave, 500);
    }
    else if(col==='finanzas') Object.assign(DB.config, sanearDoc(data||{}));
    else if(col==='marca') ponerLogo(data && data.logo);
    else if(col==='error'){ console.error(data); if(String(data&&data.code)==='permission-denied') return; toast('Error de conexión con la nube'); return; }
    else { DB[col] = sanearLista(col, data); if(typeof novedades==='function') novedades(col); }
    if(col==='users'){
      // solo se copian al perfil los campos que pueden cambiar; nunca uid, empresa, rol ni modo soporte
      const raw=(DB.users||[]).find(u=>u.id===ME.uid);
      const me = raw ? {nombre:String(raw.nombre||''), ruta:String(raw.ruta||''), activo:raw.activo, suspendido:raw.suspendido===true, estado:String(raw.estado||'')} : null;
      if(me && me.activo===false){ detenerTodo(); S.logout(); return; }
      if(me && me.suspendido===true && !ME.soporte){ detenerTodo(); ME=Object.assign(ME,me); iniciarSesion(ME); return; } if(me) ME=Object.assign(ME,me); }
    scheduleRender();
  });
  escucharEquipo();
  escucharEquipos();
  setTimeout(()=>{ try{ revisarCopiaAuto(); }catch(e){ console.error(e); } }, 8000);
  setTimeout(autoJornada, 1500);
  setTimeout(()=>subirPendientes(), 8000);   // lo que quedó guardado en este celular sin subir
  render();
}
function avisoSoporte(){
  if(!ME || !ME.soporte) return '';
  return `<div class="banner">Modo soporte: estás viendo <b>${esc((EMPRESA&&EMPRESA.nombre)||'la empresa')}</b> como su CEO. Lo que hagas aquí queda guardado en su cuenta.<span class="spacer"></span><button class="btn sm" onclick="salirSoporte()">Volver al portal</button></div>`;
}
function salirSoporte(){ try{ localStorage.removeItem('kuota_soporte'); }catch(e){} detenerTodo(); ME=null; location.href='portal.html'; }
function cerrarSesion(){
  openModal(`<h3>¿Cerrar sesión?</h3><p class="muted" style="margin-top:-8px">Para volver a entrar necesitas tu correo y contraseña.</p>${ME&&pendLeer().length?`<p style="font-size:13px"><b>Ojo:</b> en este celular hay ${pendLeer().length} registro(s) que aún no suben a la nube. No se borran: suben cuando vuelvas a entrar con este mismo usuario en este equipo.</p>`:''}
  <div class="actions"><button class="btn" onclick="closeModal()">Cancelar</button><button class="btn pri" id="btnSalir">Cerrar sesión</button></div>`);
  document.getElementById('btnSalir').onclick=async ()=>{
    closeModal(); detenerTodo(); ME=null;
    try{ localStorage.removeItem('kuota_soporte'); }catch(e){}
    try{ await S.logout(); }catch(e){ console.error(e); }
    verLogin();
  };
}

/* tema */
document.getElementById('themeBtn').onclick=()=>{
  const nx=document.documentElement.dataset.theme==='light'?'dark':'light';
  document.documentElement.dataset.theme=nx; try{localStorage.setItem('prestamos_tema',nx);}catch(e){}
};
try{ const t=localStorage.getItem('prestamos_tema'); if(t) document.documentElement.dataset.theme=t; }catch(e){}

window.addEventListener('beforeprint',()=>{ document.getElementById('main').classList.toggle('has-modal', !!document.getElementById('mbg')); });
window.addEventListener('afterprint',()=>{ document.getElementById('main').classList.remove('has-modal'); });
if(isNative()) document.documentElement.classList.add('native');

if(!S.configured){
  pantalla(`<div class="login-logo">$</div><h1>Falta conectar Firebase</h1><p class="sub">Pega la configuración de tu proyecto en <b>src/firebase-config.js</b> y vuelve a compilar.</p>`);
} else {
  // se arranca cuando ya cargaron todos los módulos (campo, equipo, ruta, fase2, avisos)
  const arrancar = () => S.watchAuth((user, prof)=>{
    if(!user){ detenerTodo(); ME=null; verLogin(); return; }
    if(!prof){ verLogin('Este usuario no tiene acceso a ningún negocio en Kuota.'); S.logout(); return; }
    iniciarSesion(prof);
  });
  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded', arrancar); else setTimeout(arrancar, 0);
}
