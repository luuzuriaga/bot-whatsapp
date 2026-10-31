// Interfaz web local: escanear WhatsApp → elegir carpeta con PDFs → elegir destino → enviar.
// Abre http://localhost:3210 en el navegador. Usa whatsapp-web.js (no oficial).

const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const express = require('express');
const QRCode = require('qrcode');
const { leerPdf } = require('./leer-pdf');
const XLSX = require('xlsx');
const chokidar = require('chokidar');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');

const PUERTO = Number(process.env.PUERTO) || 3210;

function log(...args) {
  const hora = new Date().toLocaleString('es-PE');
  console.log(`[${hora}]`, ...args);
}

// ---------- WhatsApp ----------

const wa = { estado: 'iniciando', qr: null, usuario: null };

// Usa el Chrome instalado si existe; si no, el que trae Puppeteer
const chromeInstalado = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  path.join(os.homedir(), 'AppData/Local/Google/Chrome/Application/chrome.exe'),
].find((p) => fs.existsSync(p));

// La sesión va fuera de OneDrive: si OneDrive la sincroniza, bloquea sus archivos y WhatsApp se desconecta
const CARPETA_SESION = path.join(process.env.LOCALAPPDATA || os.homedir(), 'bot-whatsapp', '.sesion');

const client = new Client({
  authStrategy: new LocalAuth({ dataPath: CARPETA_SESION }),
  puppeteer: { headless: true, args: ['--no-sandbox'], executablePath: chromeInstalado },
});

// A veces WhatsApp Web cierra un marco interno mientras la librería se prepara ("Target closed")
// y el evento "ready" nunca llega. Se reintenta ese paso para que no se quede trabado.
const attachOriginal = client.attachEventListeners.bind(client);
client.attachEventListeners = async (...args) => {
  for (let intento = 1; ; intento++) {
    try {
      return await attachOriginal(...args);
    } catch (e) {
      if (intento >= 5 || !/Target closed|Execution context was destroyed/i.test(e?.message || '')) throw e;
      log(`Reintentando la preparación de WhatsApp (${intento})...`);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
};

client.on('qr', async (qr) => {
  wa.estado = 'qr';
  wa.qr = await QRCode.toDataURL(qr, { margin: 1, width: 280 });
  log('Nuevo código QR disponible en la página.');
});

client.on('authenticated', () => {
  wa.estado = 'autenticando';
  wa.qr = null;
  log('Sesión autenticada.');
});

client.on('auth_failure', (m) => {
  wa.estado = 'error';
  log('Error de autenticación:', m);
});

client.on('ready', () => {
  wa.estado = 'listo';
  wa.qr = null;
  wa.usuario = { nombre: client.info.pushname, numero: client.info.wid.user, id: client.info.wid._serialized };
  log(`WhatsApp listo: ${wa.usuario.nombre} (+${wa.usuario.numero})`);
});

// Si WhatsApp cerró la sesión (LOGOUT), la guardada ya no sirve: se borra para que el QR nuevo funcione
client.on('disconnected', (r) => {
  const cerrada = String(r).toUpperCase() === 'LOGOUT';
  reiniciarWhatsApp(cerrada ? 'WhatsApp cerró la sesión. Generando un QR nuevo...' : `Desconectado (${r}). Reconectando...`, { borrarSesion: cerrada });
});

client.initialize().catch((e) => {
  wa.estado = 'error';
  log('No se pudo iniciar WhatsApp:', e.message);
});

// Cierra el navegador interno y vuelve a abrir WhatsApp Web (con borrarSesion, pedirá un QR nuevo)
let reconectando = false;
async function reiniciarWhatsApp(motivo, { borrarSesion = false } = {}) {
  if (reconectando) return;
  reconectando = true;
  log(motivo);
  wa.estado = 'iniciando';
  wa.qr = null;
  wa.usuario = null;
  try {
    await client.destroy();
  } catch (e) {
    log('Error al cerrar el navegador interno:', e.message);
  }
  if (borrarSesion) {
    await fs.promises.rm(CARPETA_SESION, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
      .catch((e) => log('No pude borrar la sesión guardada:', e.message));
  }
  try {
    await client.initialize();
  } catch (e) {
    wa.estado = 'error';
    log('No se pudo iniciar WhatsApp:', e.message);
  }
  reconectando = false;
}

// Errores que significan que se perdió la página de WhatsApp Web (por ejemplo, si se recargó sola)
const ERROR_CONEXION = /detached Frame|Target closed|Session closed|Execution context was destroyed|Connection closed/i;
function mensajeDeError(e) {
  if (!ERROR_CONEXION.test(e?.message || '')) return e?.message || String(e);
  reiniciarWhatsApp('Se perdió la conexión con WhatsApp Web. Reconectando...');
  return 'Se perdió la conexión con WhatsApp. Se está reconectando solo; espera unos segundos e inténtalo otra vez.';
}

// Si WhatsApp quedó con error (por ejemplo, tras suspenderse la PC), lo vuelve a intentar cada 2 minutos
setInterval(() => {
  if (wa.estado === 'error' && !reconectando && !envio?.activo) reiniciarWhatsApp('WhatsApp quedó con error. Reintentando...');
}, 120000);

// Revisa cada 30 s que la página siga viva, para reconectar antes de que falle un envío
setInterval(async () => {
  if (wa.estado !== 'listo' || reconectando || envio?.activo) return;
  try {
    await client.pupPage.evaluate(() => 1);
  } catch (e) {
    mensajeDeError(e);
  }
}, 30000);

// ---------- Servidor web ----------

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function requiereWhatsApp(req, res, next) {
  if (wa.estado !== 'listo') return res.status(409).json({ error: 'WhatsApp todavía no está conectado.' });
  next();
}

app.get('/api/estado', (req, res) => res.json({ ...wa, envio: resumenEnvio() }));

// Cierra la sesión: avisa a WhatsApp (para que tu celular quite el dispositivo), borra la sesión guardada y genera un QR nuevo
app.post('/api/cerrar-sesion', async (req, res) => {
  if (envio?.activo) return res.status(409).json({ error: 'Espera a que termine el envío en curso.' });
  let avisado = false;
  try {
    await client.pupPage.evaluate(() => window.require('WAWebSocketModel').Socket.logout());
    avisado = true;
    await new Promise((r) => setTimeout(r, 1500));
  } catch (e) {
    log('No pude avisar a WhatsApp del cierre de sesión:', e.message);
  }
  res.json({ ok: true, avisado });
  reiniciarWhatsApp('Sesión cerrada. Generando un QR nuevo...', { borrarSesion: true });
});

// Abre la ventana de Windows para elegir una carpeta (ver elegir-carpeta.ps1)
let dialogoAbierto = false;
app.post('/api/elegir-carpeta', (req, res) => {
  if (process.platform !== 'win32') return res.status(400).json({ error: 'Solo disponible en Windows.' });
  if (dialogoAbierto) return res.status(409).json({ error: 'La ventana para elegir la carpeta ya está abierta.' });
  dialogoAbierto = true;
  execFile('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'elegir-carpeta.ps1')],
    { env: { ...process.env, CARPETA_INICIAL: String(req.body?.inicial || '') }, windowsHide: true },
    (err, stdout) => {
      dialogoAbierto = false;
      if (err) return res.status(500).json({ error: `No pude abrir la ventana: ${err.message}` });
      const ruta = stdout.trim();
      res.json(ruta ? { ruta } : { cancelado: true });
    });
});

// Contenido de una carpeta: subcarpetas y PDFs
app.get('/api/carpeta', (req, res) => {
  const ruta = path.resolve(req.query.ruta || os.homedir());
  try {
    const entradas = fs.readdirSync(ruta, { withFileTypes: true });
    const carpetas = entradas
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('$'))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b, 'es'))
      .map((nombre) => {
        // Cuántos PDFs y subcarpetas tiene, para mostrarlo en la lista
        try {
          const dentro = fs.readdirSync(path.join(ruta, nombre), { withFileTypes: true });
          return { nombre, pdfs: dentro.filter((e) => e.isFile() && /\.pdf$/i.test(e.name)).length, carpetas: dentro.filter((e) => e.isDirectory() && !e.name.startsWith('.')).length };
        } catch {
          return { nombre, pdfs: 0, carpetas: 0 };
        }
      });
    const pdfs = entradas
      .filter((e) => e.isFile() && /\.pdf$/i.test(e.name) && !e.name.startsWith('~$'))
      .map((e) => {
        const st = fs.statSync(path.join(ruta, e.name));
        return { nombre: e.name, tamano: st.size, modificado: st.mtimeMs };
      })
      .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
    const envios = enviosDeCarpeta(ruta);
    for (const p of pdfs) p.envios = envios[p.nombre] || [];
    const padre = path.dirname(ruta);
    res.json({ ruta, padre: padre !== ruta ? padre : null, carpetas, pdfs });
  } catch (e) {
    res.status(400).json({ error: `No pude abrir la carpeta: ${e.message}` });
  }
});

// Vista previa de un PDF dentro de la página
app.get('/api/pdf', (req, res) => {
  const ruta = path.resolve(req.query.ruta || '');
  if (!/\.pdf$/i.test(ruta) || !fs.existsSync(ruta)) return res.status(404).end();
  res.type('application/pdf');
  fs.createReadStream(ruta).pipe(res);
});

// Texto de un PDF (con OCR si está escaneado); se guarda en memoria mientras el archivo no cambie
const cacheTexto = new Map();
function textoPdf(ruta) {
  const clave = ruta + '|' + fs.statSync(ruta).mtimeMs;
  if (!cacheTexto.has(clave)) {
    const lectura = leerPdf(ruta);
    lectura.catch(() => cacheTexto.delete(clave));
    cacheTexto.set(clave, lectura);
  }
  return cacheTexto.get(clave);
}

app.get('/api/texto', async (req, res) => {
  const ruta = path.resolve(req.query.ruta || '');
  if (!/\.pdf$/i.test(ruta) || !fs.existsSync(ruta)) return res.status(404).json({ error: 'No encontré el PDF.' });
  try {
    res.json(await textoPdf(ruta));
  } catch (e) {
    res.status(500).json({ error: `No pude leer el PDF: ${e.message}` });
  }
});

// ---------- Proveedor de cada PDF, según los Excel "Control Documentario" ----------

// Carpetas donde están los Excel de control (solo se leen los "Control Documentario*.xlsx" de la raíz)
const CARPETAS_EXCEL = [
  'C:/Users/Lucero/OneDrive - CLOUD PERU/COMPRAS - Documentos',
  'C:/Users/Lucero/OneDrive - CLOUD PERU/LOGISTICA CENTRAL - Documentos',
  'C:/Users/Lucero/OneDrive - CLOUD PERU/LOGISTICA EQUIPOS - Documentos',
  'C:/Users/Lucero/OneDrive - CLOUD PERU/LOGISTICA UCHUMARCA - Documentos',
];

const sinTildes = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const aTexto = (v) => (v === null || v === undefined ? '' : String(v).trim());
const codObra = (v) => (/^\d+$/.test(aTexto(v)) ? aTexto(v).padStart(3, '0') : aTexto(v));
const numero = (v) => (/^\d+$/.test(aTexto(v)) ? String(Number(v)) : aTexto(v));
// Serie sin ceros a la izquierda y con su letra si la tiene: "001" → "1", "B001" y "B-01" → "B1"
const serieNorm = (v) => {
  const t = aTexto(v).toUpperCase().replace(/[\s\-.]/g, '');
  const m = t.match(/^([A-Z]*)0*(\d*)$/);
  return m ? m[1] + (m[2] ? String(Number(m[2])) : '') : t;
};
// DNI de una persona natural: el propio DNI (8 dígitos) o el que va dentro de su RUC 10 (10 + DNI + dígito)
const dniDe = (doc) => (/^\d{8}$/.test(doc) ? doc : /^10\d{9}$/.test(doc) ? doc.slice(2, 10) : null);

// Filas de una hoja como objetos, ubicando la fila de títulos (la que contiene `columnaClave`)
function filasDeHoja(hoja, columnaClave) {
  const filas = XLSX.utils.sheet_to_json(hoja, { header: 1, defval: null, raw: true });
  const iTitulos = filas.slice(0, 10).findIndex((f) => f.some((c) => sinTildes(c) === columnaClave));
  if (iTitulos < 0) return [];
  const titulos = filas[iTitulos].map(sinTildes);
  return filas.slice(iTitulos + 1).map((f) => Object.fromEntries(titulos.map((t, i) => [t, f[i]])));
}

// Lee un Excel de control y arma sus índices; se vuelve a leer solo si el archivo cambió
const cacheExcel = new Map();
function indiceDeExcel(ruta) {
  const mtime = fs.statSync(ruta).mtimeMs;
  const previo = cacheExcel.get(ruta);
  if (previo?.mtime === mtime) return previo;

  const libro = XLSX.readFile(ruta, { sheets: ['Expedientes', 'Correos', 'Proveedores'], dense: true });
  const ordenes = new Map(); // "029|OC|518" → [{ ruc, razon, concepto, serie, obra }]
  const razones = new Map(); // RUC o DNI → razón social
  const personas = new Map(); // DNI → { doc: su RUC 10 si se conoce, si no el DNI; razon }
  const obras = new Map(); // código de obra → nombre en minúsculas, ej. "029" → "uchumarca"
  const agregar = (clave, dato) => (ordenes.get(clave) || ordenes.set(clave, []).get(clave)).push(dato);
  const registrar = (doc, razon) => {
    if (!doc) return;
    if (razon && !razones.has(doc)) razones.set(doc, razon);
    const dni = dniDe(doc);
    if (!dni) return;
    const p = personas.get(dni) || { doc, razon: '' };
    if (doc.length === 11) p.doc = doc;
    if (!p.razon && razon) p.razon = razon;
    personas.set(dni, p);
  };

  if (libro.Sheets.Proveedores) {
    for (const f of filasDeHoja(libro.Sheets.Proveedores, 'ruc')) {
      registrar(aTexto(f.ruc), aTexto(f['razon social']));
    }
  }
  if (libro.Sheets.Expedientes) {
    for (const f of filasDeHoja(libro.Sheets.Expedientes, 'ruc proveedor')) {
      const tipo = aTexto(f.tipo).toUpperCase(), corr = numero(f.correlativo);
      if (!tipo || !corr) continue;
      const ruc = aTexto(f['ruc proveedor']), razon = aTexto(f['razon social']);
      registrar(ruc, razon);
      if (aTexto(f['cod. obra']) && aTexto(f.obra)) obras.set(codObra(f['cod. obra']), sinTildes(f.obra));
      agregar(`${codObra(f['cod. obra'])}|${tipo}|${corr}`, { ruc, razon, concepto: aTexto(f.concepto), serie: serieNorm(f.serie), obra: aTexto(f.obra) });
    }
  }
  // Los correos también traen el RUC del proveedor, sirve cuando el expediente aún no lo tiene
  if (libro.Sheets.Correos) {
    for (const f of filasDeHoja(libro.Sheets.Correos, 'ruc proveedor')) {
      const tipo = aTexto(f.tipo).toUpperCase(), corr = numero(f.correlativo), ruc = aTexto(f['ruc proveedor']);
      registrar(ruc, '');
      if (tipo && corr && ruc) agregar(`${codObra(f['cod. obra'])}|${tipo}|${corr}`, { ruc, razon: '', concepto: '', serie: serieNorm(f.serie), obra: aTexto(f.obra), deCorreo: true });
    }
  }

  const indice = { mtime, ordenes, razones, personas, obras, nombre: path.basename(ruta) };
  cacheExcel.set(ruta, indice);
  log(`Excel leído: ${indice.nombre} (${ordenes.size} órdenes)`);
  return indice;
}

function indicesExcel() {
  const indices = [], errores = [];
  for (const carpeta of CARPETAS_EXCEL) {
    let archivos = [];
    try {
      archivos = fs.readdirSync(carpeta).filter((n) => /^control documentario.*\.xls[xm]?$/i.test(n) && !n.startsWith('~$'));
    } catch (e) {
      errores.push(`No pude abrir ${carpeta}: ${e.message}`);
    }
    for (const n of archivos) {
      try {
        indices.push(indiceDeExcel(path.join(carpeta, n)));
      } catch (e) {
        errores.push(`No pude leer ${n}: ${e.message}`);
      }
    }
  }
  return { indices, errores };
}

// Saca del nombre del PDF el tipo y número de orden, la obra y el RUC o DNI.
// Ej. "11492. 029-OC-01-518-2026_3ER PAGO..." → { obra: '029', tipo: 'OC', serie: '1', correlativo: '518' }
//     "029-OS-B-01-11-2026_ALQ. VIVIENDA..." → { obra: '029', tipo: 'OS', serie: 'B1', correlativo: '11' }
function datosDelNombre(nombre, carpeta) {
  const base = nombre.replace(/\.pdf$/i, '');
  const r = { obra: null, tipo: null, serie: null, correlativo: null, ruc: null, dni: null };
  const m = base.match(/(?:^|[^A-Z])(O\.?\s?[CS])\.?[\s\-.]*(?:N[°º.]?\s*)?(?:([A-Z])[\s\-.]*)?(\d+(?:[\s\-.]+\d+)*)/i);
  if (m) {
    r.tipo = m[1].replace(/[^A-Z]/gi, '').toUpperCase();
    const nums = m[3].split(/[\s\-.]+/);
    if (nums.length > 1 && /^20\d\d$/.test(nums[nums.length - 1])) nums.pop(); // el año del final
    r.correlativo = numero(nums.pop());
    if (nums.length || m[2]) r.serie = serieNorm((m[2] || '') + (nums.pop() || ''));
    const antes = base.slice(0, m.index + 1).match(/(?:^|[\s.\-_])(\d{3})[\s\-_]*O?$/i);
    if (antes) r.obra = antes[1];
  }
  // La obra también sale de la carpeta, ej. "...\029. Uchumarca\10. Octubre"
  if (!r.obra) r.obra = path.resolve(carpeta || '').split(/[\\/]/).map((s) => s.match(/^(\d{3})\.\s/)?.[1]).filter(Boolean).pop() || null;
  r.ruc = base.match(/(?<!\d)(?:10|15|17|20)\d{9}(?!\d)/)?.[0] || null;
  // Un número suelto de 8 dígitos es un DNI, salvo que parezca una fecha (20261019)
  r.dni = (base.match(/(?<!\d)\d{8}(?!\d)/g) || []).find((n) => !/^20\d\d[01]\d[0-3]\d$/.test(n)) || null;
  return r;
}

// Misma orden: igual tipo y número, y la serie no se contradice ("B1" no es la misma orden que una sin serie)
const mismaOrden = (x, d) => x.tipo === d.tipo && x.correlativo === d.correlativo &&
  (x.serie && d.serie ? x.serie === d.serie : !/[A-Z]/.test(x.serie || '') && !/[A-Z]/.test(d.serie || ''));

// Carpetas de cada orden en OneDrive: <OBRA ÁMBITO>\PAGO o AUTORIZACION\OC u OS\<OC 583>
let cacheCarpetas = { hora: 0, mapa: new Map() };
function carpetasDeOrdenes() {
  if (Date.now() - cacheCarpetas.hora < 5 * 60 * 1000) return cacheCarpetas.mapa;
  const subcarpetas = (ruta) => {
    try {
      return fs.readdirSync(ruta, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      return [];
    }
  };
  const mapa = new Map(); // "OC|583" → [{ ruta, obra: 'uchumarca', etapa: 'PAGO' }]
  for (const raiz of CARPETAS_EXCEL) {
    for (const obra of subcarpetas(raiz)) {
      for (const etapa of subcarpetas(path.join(raiz, obra)).filter((n) => /^(pago|autorizacion)$/.test(sinTildes(n)))) {
        for (const tipo of subcarpetas(path.join(raiz, obra, etapa)).filter((n) => /^O[CS]$/i.test(n))) {
          for (const n of subcarpetas(path.join(raiz, obra, etapa, tipo))) {
            const m = n.match(/^(O[CS])\s*(\d+)$/i);
            if (!m) continue;
            const clave = `${m[1].toUpperCase()}|${numero(m[2])}`;
            (mapa.get(clave) || mapa.set(clave, []).get(clave)).push({
              ruta: path.join(raiz, obra, etapa, tipo, n),
              obra: sinTildes(obra).replace(/\s+(obra|central|equipos)$/, ''),
              etapa: etapa.toUpperCase(),
            });
          }
        }
      }
    }
  }
  cacheCarpetas = { hora: Date.now(), mapa };
  return mapa;
}

// Datos del PDF de una OC/OS: "Proveedor: ...", "Ruc o Dni: ...", "Cta Cte: ...", "CCI: ...", "Nro. de la Orden: 001-583"
function datosDeOrden(texto) {
  let razon = texto.match(/Proveedor\s*:\s*([^\n]+)/i)?.[1].trim() || '';
  if (/^(ruc|dni)\b/i.test(razon)) razon = '';
  const nro = texto.match(/Nro\.?\s*de\s*la\s*Orden\s*:?\s*(\d+)\s*-\s*(\d+)/i);
  return {
    ruc: texto.match(/Ruc(?:\s*o\s*Dni)?\s*:?\s*(\d{11}|\d{8})(?!\d)/i)?.[1] || '',
    razon,
    cuentas: [...texto.matchAll(/(?:Cta\.?\s*Cte|CCI)[^:\n]*:\s*(\d[\d\s-]{7,}\d)/gi)].map((m) => m[1].replace(/\D/g, '')),
    correlativo: nro ? numero(nro[2]) : '',
  };
}

// Busca el proveedor en la carpeta de la orden: primero el PDF de la OC/OS y luego otros pagos con RUC o DNI en el nombre
async function buscarEnCarpetasDeOrden(d, indices) {
  let carpetas = carpetasDeOrdenes().get(`${d.tipo}|${d.correlativo}`) || [];
  const nombreObra = d.obra && indices.map((ix) => ix.obras.get(d.obra)).find(Boolean);
  if (nombreObra) carpetas = carpetas.filter((c) => c.obra === nombreObra);
  else if (new Set(carpetas.map((c) => c.obra)).size > 1) return null; // sin la obra no se sabe cuál carpeta es
  carpetas = [...carpetas].sort((a, b) => (b.etapa === 'PAGO') - (a.etapa === 'PAGO'));

  for (const c of carpetas) {
    let archivos;
    try {
      archivos = fs.readdirSync(c.ruta).filter((n) => /\.pdf$/i.test(n) && !n.startsWith('~$'));
    } catch {
      continue;
    }
    const fuente = (n) => path.join(...c.ruta.split(/[\\/]/).slice(-4), n);
    for (const n of archivos.filter((n) => /^O\.?\s?[CS]\b/i.test(n) && mismaOrden(datosDelNombre(n), d))) {
      try {
        const o = datosDeOrden((await textoPdf(path.join(c.ruta, n))).texto);
        if (o.correlativo && o.correlativo !== d.correlativo) continue;
        if (o.ruc || o.razon) return { ...o, fuente: fuente(n) };
      } catch (e) {
        log(`No pude leer ${n}: ${e.message}`);
      }
    }
    for (const n of archivos) {
      const x = datosDelNombre(n);
      if ((x.ruc || x.dni) && mismaOrden(x, d)) return { ruc: x.ruc || x.dni, razon: '', cuentas: [], fuente: fuente(n) };
    }
  }
  return null;
}

// Partes del nombre del archivo: N° de operación, orden, concepto y al final el RUC o DNI.
// "11492. 029-OC-01-518-2026_3ER PAGO CONCRETOGOVIZA" → { operacion: '11492', orden: '029-OC-01-518-2026', concepto: '3ER PAGO CONCRETOGOVIZA' }
// "11723. PAGO DETRACCION" → { operacion: '11723', orden: '', concepto: 'PAGO DETRACCION' }
function partesDelNombre(nombre) {
  let resto = nombre.replace(/\.pdf$/i, '').trim();
  const op = resto.match(/^(\d+)\.\s*/);
  if (op) resto = resto.slice(op[0].length);
  const trozos = resto.split('_').map((s) => s.trim()).filter(Boolean);
  if (trozos.length > 1 && /^(\d{8}|\d{11})$/.test(trozos[trozos.length - 1])) trozos.pop();
  const orden = trozos.length > 1 ? trozos.shift() : '';
  return { operacion: op?.[1] || '', orden, concepto: trozos.join(' ') };
}

// Constancia del banco: a quién se le pagó (titular de la cuenta destino), su cuenta, la referencia y el monto.
// "Cuenta / Tarjeta / Servicio Beneficiario 00110321700100057854 EMPRESA COMUNAL DE SERVICIOS" (el nombre puede seguir en la línea siguiente)
// "Importe Cargado 6,395.50 SOLES" → { monto: 6395.5, moneda: 'S/' }; "Fecha / Hora 2026-10-22 18:51:23" → fechaPago '22/10/2026'
function datosDelComprobante(texto) {
  const m = texto.match(/Beneficiario:?\s+(\d[\d-]{9,})\s+([^\n]+)(?:\n(?!(?:Fecha|Tipo|N[uú]mero|Referencia|Importe)\b)([^\n:]+)(?=\n))?/i);
  const imp = texto.match(/Importe(?:\s+\w+)?:?\s+(?:S\/\.?|US\$)?\s*([\d,]+\.\d{2})\s*(SOLES|PEN|D[OÓ]LARES|USD)?/i);
  const f = texto.match(/Fecha\s*\/\s*Hora:?\s+(\d{4})-(\d{2})-(\d{2})/i);
  return {
    beneficiario: m ? [m[2], m[3]].filter(Boolean).join(' ').trim() : '',
    cuenta: m ? m[1].replace(/\D/g, '') : '',
    referencia: texto.match(/^Referencia:?\s+(.+)$/im)?.[1].trim() || '',
    operacion: numero(texto.match(/(?:N[uú]mero de Operaci[oó]n|Detalle del movimiento:?)\s+(\d+)/i)?.[1] || ''),
    monto: imp ? Number(imp[1].replace(/,/g, '')) : null,
    moneda: imp ? (/d[oó]lares|usd|\$/i.test(imp[0]) ? 'US$' : 'S/') : '',
    fechaPago: f ? `${f[3]}/${f[2]}/${f[1]}` : '',
  };
}

// ¿Son la misma empresa o persona? Compara las palabras importantes, sin "S.A.C.", "SOCIEDAD ANONIMA CERRADA", etc.
const PALABRAS_IGNORADAS = new Set(['sac', 'saa', 'srl', 'eirl', 'sociedad', 'anonima', 'cerrada', 'abierta', 'empresa', 'individual', 'responsabilidad', 'limitada', 'del', 'las', 'los', 'comercial']);
function mismoNombre(a, b) {
  const palabras = (s) => new Set(sinTildes(s).replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((p) => p.length > 2 && !PALABRAS_IGNORADAS.has(p)));
  const [pa, pb] = [palabras(a), palabras(b)];
  if (!pa.size || !pb.size) return null;
  const [menor, mayor] = pa.size <= pb.size ? [pa, pb] : [pb, pa];
  return [...menor].filter((p) => mayor.has(p)).length / menor.size >= 0.6;
}

// ---------- Razón social desde SUNAT (RUC) o RENIEC (DNI), con Decolecta ----------
// Solo se consulta cuando los Excel no la tienen; cada respuesta se guarda para no pagar dos veces la misma consulta.
const ARCHIVO_TOKEN_SUNAT = path.join(__dirname, 'sunat-token.txt');
const ARCHIVO_CACHE_SUNAT = path.join(__dirname, 'sunat-cache.json');
let cacheSunat = {};
try {
  cacheSunat = JSON.parse(fs.readFileSync(ARCHIVO_CACHE_SUNAT, 'utf8'));
} catch {}
const sinRespuestaSunat = new Set(); // documentos que fallaron en esta sesión, para no reintentar a cada rato

async function razonSunat(doc) {
  if (!/^(\d{8}|\d{11})$/.test(doc || '')) return '';
  if (cacheSunat[doc]) return cacheSunat[doc];
  if (sinRespuestaSunat.has(doc)) return '';
  let token = '';
  try {
    token = fs.readFileSync(ARCHIVO_TOKEN_SUNAT, 'utf8').trim();
  } catch {}
  if (!token) return '';
  const url = doc.length === 11
    ? `https://api.decolecta.com/v1/sunat/ruc?numero=${doc}`
    : `https://api.decolecta.com/v1/reniec/dni?numero=${doc}`;
  try {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`respondió ${r.status}`);
    const d = await r.json();
    const razon = aTexto(d.razon_social || d.full_name);
    if (!razon) throw new Error('sin razón social');
    cacheSunat[doc] = razon;
    fs.writeFileSync(ARCHIVO_CACHE_SUNAT, JSON.stringify(cacheSunat));
    log(`SUNAT: ${doc} → ${razon}`);
    return razon;
  } catch (e) {
    sinRespuestaSunat.add(doc);
    log(`No pude consultar ${doc} en SUNAT/RENIEC: ${e.message}`);
    return '';
  }
}

// El beneficiario del comprobante sirve de razón social solo si es un nombre (no "Doc. Identidad R - 2060...")
const pareceNombre = (s) => /[A-Za-zÁÉÍÓÚÑáéíóúñ]{3,}/.test(s || '') && !/doc\.?\s*identidad|^\W*\d/i.test(s);

async function buscarProveedor(nombre, carpeta, indices) {
  const d = datosDelNombre(nombre, carpeta);

  // El comprobante dice a quién se le pagó; si el nombre del PDF no trae la orden, se toma de su "Referencia"
  const partes = partesDelNombre(nombre);
  let comp = { beneficiario: '', cuenta: '', referencia: '', operacion: '', monto: null, moneda: '', fechaPago: '' };
  const rutaPdf = path.join(path.resolve(carpeta || ''), nombre);
  if (/\.pdf$/i.test(nombre) && fs.existsSync(rutaPdf)) {
    try {
      comp = datosDelComprobante((await textoPdf(rutaPdf)).texto);
    } catch (e) {
      log(`No pude leer ${nombre}: ${e.message}`);
    }
  }
  if (!d.tipo && comp.referencia) {
    const r = datosDelNombre(comp.referencia, carpeta);
    if (r.tipo) Object.assign(d, { tipo: r.tipo, serie: r.serie, correlativo: r.correlativo, obra: r.obra || d.obra });
  }

  const orden = d.tipo && d.correlativo ? `${d.tipo} ${d.correlativo}` : '';
  let encontrado = null;

  if (d.tipo && d.correlativo) {
    // Con obra: búsqueda exacta. Sin obra: solo si todas las coincidencias son del mismo proveedor
    const candidatos = indices.flatMap((ix) => {
      if (d.obra) return (ix.ordenes.get(`${d.obra}|${d.tipo}|${d.correlativo}`) || []).map((x) => ({ ...x, fuente: ix.nombre }));
      return [...ix.ordenes].filter(([k]) => k.endsWith(`|${d.tipo}|${d.correlativo}`)).flatMap(([, v]) => v.map((x) => ({ ...x, fuente: ix.nombre })));
    }).filter((x) => x.ruc);
    const lista = candidatos.filter((x) => mismaOrden({ ...d, serie: x.serie }, d)).sort((a, b) => !!a.deCorreo - !!b.deCorreo);
    if (lista.length && (d.obra || new Set(lista.map((x) => x.ruc)).size === 1)) encontrado = lista[0];
  }
  const persona = (doc) => indices.map((ix) => ix.personas.get(dniDe(doc))).find(Boolean);
  if (!encontrado && d.ruc) encontrado = { ruc: d.ruc, razon: '', concepto: '', fuente: 'nombre del PDF' };
  // Con solo el DNI, se acepta si esa persona está en algún Excel (con su DNI o con su RUC 10)
  if (!encontrado && d.dni && persona(d.dni)) encontrado = { ruc: persona(d.dni).doc, razon: '', concepto: '', fuente: 'DNI del nombre del PDF' };

  // La carpeta de la orden en OneDrive: da el proveedor si no está en los Excel, y siempre las cuentas para verificar el pago
  const enCarpeta = orden ? await buscarEnCarpetasDeOrden(d, indices) : null;
  if (!encontrado && enCarpeta) encontrado = { ruc: enCarpeta.ruc, razon: enCarpeta.razon, concepto: '', fuente: enCarpeta.fuente };
  else if (encontrado && enCarpeta && !encontrado.razon && (!enCarpeta.ruc || enCarpeta.ruc === encontrado.ruc)) encontrado.razon = enCarpeta.razon;

  if (encontrado?.ruc) {
    // Si el Excel tiene el DNI pero en otra fila figura su RUC 10, se usa el RUC
    if (encontrado.ruc.length === 8 && persona(encontrado.ruc)?.doc.length === 11) encontrado.ruc = persona(encontrado.ruc).doc;
    if (!encontrado.razon) encontrado.razon = indices.map((ix) => ix.razones.get(encontrado.ruc)).find(Boolean) || persona(encontrado.ruc)?.razon || '';
  }
  // DNI del nombre que no está en ningún lado: se muestra igual, el nombre lo da el beneficiario
  const doc = encontrado?.ruc || (!encontrado && d.dni) || '';
  // Sin razón social en los Excel: se consulta SUNAT/RENIEC y, si no responde, se usa el beneficiario del comprobante
  if (doc && !encontrado?.razon) {
    const razon = (await razonSunat(doc)) || (pareceNombre(comp.beneficiario) ? comp.beneficiario : '');
    if (razon) encontrado = { concepto: '', fuente: 'nombre del PDF', ...encontrado, ruc: doc, razon };
  }

  // Verificación del pago: la cuenta del comprobante contra las de la OC/OS, o si no, el nombre del beneficiario contra el proveedor
  let verificacion = null;
  if (comp.beneficiario) {
    const cuentas = enCarpeta?.cuentas || [];
    const cuentaOk = cuentas.length && comp.cuenta.length >= 10 ? cuentas.some((c) => c.includes(comp.cuenta.slice(-10))) : null;
    const nombreOk = encontrado?.razon ? mismoNombre(encontrado.razon, comp.beneficiario) : null;
    if (cuentaOk) verificacion = { estado: 'ok', detalle: 'La cuenta del comprobante es la de la orden' };
    else if (cuentaOk === false) verificacion = { estado: 'distinto', detalle: 'La cuenta del comprobante no es la que figura en la orden' };
    else if (nombreOk) verificacion = { estado: 'ok', detalle: 'El beneficiario es el proveedor' };
    else if (nombreOk === false) verificacion = { estado: 'distinto', detalle: 'El beneficiario no es el proveedor' };
  }

  return {
    obra: d.obra, orden, encontrado: !!(encontrado?.ruc || encontrado?.razon), dni: d.dni || '',
    ruc: doc, tipoDoc: doc ? (doc.length === 8 ? 'DNI' : 'RUC') : '',
    razon: encontrado?.razon || '', concepto: encontrado?.concepto || '', fuente: encontrado?.fuente || '',
    beneficiario: comp.beneficiario, cuentaBeneficiario: comp.cuenta, verificacion,
    // Del nombre del archivo (si no trae el N° de operación, se toma del comprobante)
    operacion: partes.operacion || comp.operacion, ordenTexto: partes.orden, conceptoArchivo: partes.concepto, referenciaBanco: comp.referencia,
    monto: comp.monto, moneda: comp.moneda, fechaPago: comp.fechaPago,
  };
}

// body: { carpeta, archivos: ["a.pdf", ...] } → { "a.pdf": { orden, ruc, razon, concepto, fuente, encontrado } }
app.post('/api/proveedores', async (req, res) => {
  const { carpeta, archivos } = req.body || {};
  if (!Array.isArray(archivos)) return res.status(400).json({ error: 'Faltan los archivos.' });
  try {
    const { indices, errores } = indicesExcel();
    const resultado = {};
    for (const n of archivos) resultado[n] = await buscarProveedor(path.basename(String(n)), carpeta, indices);
    res.json({ resultado, errores });
  } catch (e) {
    res.status(500).json({ error: `No pude buscar en los Excel: ${e.message}` });
  }
});

// Grupos y contactos con los que ya tienes chat
app.get('/api/chats', requiereWhatsApp, async (req, res) => {
  try {
    const chats = await client.getChats();
    const lista = chats
      .filter((c) => !c.isReadOnly && c.id.server !== 'broadcast' && c.id._serialized !== 'status@broadcast')
      .map((c) => ({
        id: c.id._serialized,
        nombre: c.name || c.id.user,
        tipo: c.isGroup ? 'grupo' : 'contacto',
        // Los contactos "@lid" usan un código interno, no su número de teléfono
        numero: c.id.server === 'c.us' ? c.id.user : null,
      }));
    res.json(lista);
  } catch (e) {
    res.status(500).json({ error: mensajeDeError(e) });
  }
});

// Convierte un número de teléfono en un destino válido
app.get('/api/numero', requiereWhatsApp, async (req, res) => {
  const digitos = String(req.query.numero || '').replace(/\D/g, '');
  if (digitos.length < 8) return res.status(400).json({ error: 'Escribe el número con código de país, ej. 51987654321.' });
  try {
    const numberId = await client.getNumberId(digitos);
    if (!numberId) return res.status(404).json({ error: 'Ese número no tiene WhatsApp.' });
    res.json({ id: numberId._serialized, nombre: `+${numberId.user}`, tipo: 'contacto', numero: numberId.user });
  } catch (e) {
    res.status(500).json({ error: mensajeDeError(e) });
  }
});

// ---------- Envío ----------

// ---------- Registro de envíos en Excel ----------
// Cada PDF enviado se anota en este Excel; así se sabe qué ya se envió a cada grupo sin mover los archivos.

// Desde el 26/10/2026: el archivo anterior ("Registro envios de WhatsApp 2026.xlsx") quedó trabado en OneDrive
const REGISTRO_EXCEL = 'C:/Users/Lucero/OneDrive - CLOUD PERU (1)/Tesoreria/2026/Registro envios WhatsApp 2026 - bot.xlsx';
const REGISTRO_HOJA = 'Envíos';
// Los datos del pago van separados en columnas; se ubican por el nombre de la columna, no por su posición
const REGISTRO_COLUMNAS = [
  'Fecha', 'Hora', 'Grupo', 'N° Operación', 'Orden', 'Obra', 'Tipo', 'Serie', 'Correlativo', 'Año', 'Referencia',
  'Tipo doc', 'RUC / DNI', 'Razón social', 'Beneficiario', 'Moneda', 'Monto', 'Fecha pago', 'Estado', 'Archivo', 'Carpeta', 'Mensaje', 'ID grupo',
];
const REGISTRO_ANCHOS = [11, 9, 30, 12, 22, 18, 6, 6, 11, 6, 35, 8, 13, 40, 40, 7, 12, 11, 9, 45, 50, 50, 28];
// Filas que aún no se pudieron escribir en el Excel (por ejemplo, porque estaba abierto); se reintentan solas
const ARCHIVO_PENDIENTES = path.join(__dirname, 'registro-pendiente.json');
let pendientesExcel = [];
try {
  pendientesExcel = JSON.parse(fs.readFileSync(ARCHIVO_PENDIENTES, 'utf8'));
} catch {}

const mismaCarpeta = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
// En el Excel la carpeta va sin "C:\Users\Lucero\" para que se lea mejor; al leerla se le vuelve a poner
const INICIO_USUARIO = os.homedir().replace(/[\\/]$/, '') + path.sep;
const carpetaParaExcel = (c) => (c.toLowerCase().startsWith(INICIO_USUARIO.toLowerCase()) ? c.slice(INICIO_USUARIO.length) : c);
const carpetaDelExcel = (c) => (path.isAbsolute(c) ? c : path.join(os.homedir(), c));

// Filas del Excel (más las pendientes); se vuelve a leer solo si el archivo cambió
let cacheRegistro = { mtime: null, filas: [] };
function filasRegistro() {
  try {
    const mtime = fs.statSync(REGISTRO_EXCEL).mtimeMs;
    if (cacheRegistro.mtime !== mtime) {
      const libro = XLSX.readFile(REGISTRO_EXCEL);
      const hoja = libro.Sheets[REGISTRO_HOJA] || libro.Sheets[libro.SheetNames[0]];
      cacheRegistro = { mtime, filas: XLSX.utils.sheet_to_json(hoja, { defval: '', raw: false }) };
    }
  } catch (e) {
    if (e.code !== 'ENOENT') log('No pude leer el Excel de registro:', e.message);
  }
  return [...cacheRegistro.filas, ...pendientesExcel];
}

// Envíos ya hechos de los PDFs de una carpeta: { "archivo.pdf": [{ grupo, id, fecha }] }
function enviosDeCarpeta(carpeta) {
  const envios = {};
  for (const f of filasRegistro()) {
    if (sinTildes(f.Estado) !== 'enviado' || !f.Carpeta || !mismaCarpeta(carpetaDelExcel(aTexto(f.Carpeta)), carpeta)) continue;
    (envios[f.Archivo] ||= []).push({ grupo: aTexto(f.Grupo), id: aTexto(f['ID grupo']), fecha: `${aTexto(f.Fecha)} ${aTexto(f.Hora)}`.trim() });
  }
  return envios;
}

function guardarPendientes() {
  try {
    fs.writeFileSync(ARCHIVO_PENDIENTES, JSON.stringify(pendientesExcel));
  } catch (e) {
    log('No pude guardar los envíos pendientes de registrar:', e.message);
  }
}

// Copia del registro en JSON para Power Automate (SincronizarControlVouchers); así la nube nunca abre el Excel
// y no le traba la sincronización. Mismo formato que devolvía el script LeerEnviosWhatsApp (filas de textos).
// El nombre del JSON no cambia aunque cambie el Excel: el flujo de Power Automate lo lee por esta ruta
const REGISTRO_JSON = 'C:/Users/Lucero/OneDrive - CLOUD PERU (1)/Tesoreria/2026/Registro envios de WhatsApp 2026.json';
function exportarRegistroJson(hoja) {
  try {
    if (!hoja) {
      const libro = XLSX.readFile(REGISTRO_EXCEL);
      hoja = libro.Sheets[REGISTRO_HOJA] || libro.Sheets[libro.SheetNames[0]];
    }
    const filas = XLSX.utils.sheet_to_json(hoja, { header: 1, defval: '', raw: false, blankrows: false }).map((f) => f.map(aTexto));
    const temporal = REGISTRO_JSON + '.tmp';
    fs.writeFileSync(temporal, JSON.stringify(filas));
    fs.renameSync(temporal, REGISTRO_JSON);
  } catch (e) {
    if (e.code !== 'ENOENT') log('No pude guardar la copia JSON del registro:', e.message);
  }
}

// Agrega las filas pendientes al final del Excel; si está abierto en Excel, quedan para el siguiente intento
function escribirPendientes() {
  if (!pendientesExcel.length) return true;
  try {
    let libro, hoja;
    if (fs.existsSync(REGISTRO_EXCEL)) {
      libro = XLSX.readFile(REGISTRO_EXCEL);
      hoja = libro.Sheets[REGISTRO_HOJA] || libro.Sheets[libro.SheetNames[0]];
    } else {
      fs.mkdirSync(path.dirname(REGISTRO_EXCEL), { recursive: true });
      libro = XLSX.utils.book_new();
      hoja = XLSX.utils.aoa_to_sheet([REGISTRO_COLUMNAS]);
      hoja['!cols'] = REGISTRO_ANCHOS.map((wch) => ({ wch }));
      XLSX.utils.book_append_sheet(libro, hoja, REGISTRO_HOJA);
    }
    // Cada dato va en la columna con su nombre; si al Excel le falta alguna columna, se agrega al final
    const cabecera = (XLSX.utils.sheet_to_json(hoja, { header: 1, defval: '' })[0] || []).map(aTexto);
    const faltan = REGISTRO_COLUMNAS.filter((c) => !cabecera.includes(c));
    if (faltan.length) {
      XLSX.utils.sheet_add_aoa(hoja, [faltan], { origin: { r: 0, c: cabecera.length } });
      cabecera.push(...faltan);
    }
    const desde = XLSX.utils.decode_range(hoja['!ref']).e.r + 1;
    XLSX.utils.sheet_add_aoa(hoja, pendientesExcel.map((f) => cabecera.map((c) => f[c] ?? '')), { origin: { r: desde, c: 0 } });
    const colMonto = cabecera.indexOf('Monto');
    pendientesExcel.forEach((f, i) => {
      const celda = hoja[XLSX.utils.encode_cell({ r: desde + i, c: colMonto })];
      if (celda?.t === 'n') celda.z = '#,##0.00';
    });
    fs.writeFileSync(REGISTRO_EXCEL, XLSX.write(libro, { type: 'buffer', bookType: 'xlsx' }));
    exportarRegistroJson(hoja);
    log(`Registro: ${pendientesExcel.length} envío(s) anotados en el Excel.`);
    pendientesExcel = [];
    guardarPendientes();
    return true;
  } catch (e) {
    if (!['EBUSY', 'EPERM', 'EACCES'].includes(e.code)) log('No pude escribir en el Excel de registro:', e.message);
    return false;
  }
}

// Huella (contenido) de cada PDF enviado: así un PDF renombrado no se vuelve a enviar al mismo grupo
const ARCHIVO_HUELLAS = path.join(__dirname, 'huellas-enviadas.json');
let huellas = {}; // sha1 → [{ grupo, id, fecha, archivo }]
try {
  huellas = JSON.parse(fs.readFileSync(ARCHIVO_HUELLAS, 'utf8'));
} catch {}
const cacheHuella = new Map();
function huellaDe(ruta) {
  try {
    const st = fs.statSync(ruta), firma = `${st.size}|${st.mtimeMs}`, previa = cacheHuella.get(ruta);
    if (previa?.firma === firma) return previa.huella;
    const huella = crypto.createHash('sha1').update(fs.readFileSync(ruta)).digest('hex');
    cacheHuella.set(ruta, { firma, huella });
    return huella;
  } catch {
    return null;
  }
}
function anotarHuella(ruta, envio) {
  const h = huellaDe(ruta);
  if (!h) return false;
  const lista = (huellas[h] ||= []);
  if (lista.some((e) => e.id === envio.id)) return false;
  lista.push(envio);
  return true;
}
function guardarHuellas() {
  try {
    fs.writeFileSync(ARCHIVO_HUELLAS, JSON.stringify(huellas));
  } catch (e) {
    log('No pude guardar las huellas de los envíos:', e.message);
  }
}
// Envíos de un PDF por su contenido (aunque se haya enviado con otro nombre)
const enviosPorHuella = (ruta) => huellas[huellaDe(ruta)] || [];

// Datos del pago según el mensaje enviado, para los envíos en que la página no los mandó aparte:
// "🧾 *Operación N° 8708*\n📑 *Orden:* 030-OC-01-91-2026\n🔢 *RUC:* 20486024446..." → { operacion: '8708', orden: '030-OC-01-91-2026', tipoDoc: 'RUC', ... }
function datosDelMensaje(mensaje) {
  const t = String(mensaje || '').replace(/\*/g, '');
  const dato = (re) => t.match(re)?.[1].trim() || '';
  const doc = t.match(/^\W*(RUC|DNI):\s*(\d+)/im);
  return {
    operacion: dato(/Operaci[oó]n N°\s*(\S+)/i),
    orden: dato(/^\W*Orden:\s*(.+)$/im),
    referencia: dato(/^\W*(?:Referencia|Concepto):\s*(.+)$/im),
    tipoDoc: doc?.[1].toUpperCase() || '',
    ruc: doc?.[2] || '',
    razon: dato(/^\W*(?:Raz[oó]n social|Proveedor):\s*(.+)$/im),
    beneficiario: dato(/^\W*Beneficiario:\s*(.+)$/im),
  };
}

// Orden separada para el Excel; se prueba con la orden del mensaje, el nombre del PDF y la referencia del banco.
// "029-OC-01-518-2026" en "...\029. Uchumarca\..." → { obra: '029. Uchumarca', tipo: 'OC', serie: '01', correlativo: '518', anio: '2026' }
function partesDeOrden(textos, carpeta) {
  const carpetaObra = (cod) => {
    const nombre = (lista) => lista.find((s) => s.startsWith(`${cod}. `));
    let obras = [];
    try {
      obras = fs.readdirSync(DETECTOR_RAIZ);
    } catch {}
    return nombre(path.resolve(carpeta || '').split(/[\\/]/)) || nombre(obras) || cod;
  };
  for (const t of textos.map(aTexto).filter(Boolean)) {
    const d = datosDelNombre(t, carpeta);
    if (!d.tipo) continue;
    // Dos órdenes pagadas juntas: "OS-01-313, 371"
    const varias = t.match(/\d+(?:\s*,\s*\d+)+/)?.[0].replace(/\s*,\s*/g, ', ');
    return {
      obra: d.obra ? carpetaObra(d.obra) : '', tipo: d.tipo,
      serie: (d.serie || '').replace(/\d+$/, (n) => n.padStart(2, '0')),
      correlativo: varias || d.correlativo || '', anio: t.match(/(?<!\d)(20\d\d)(?!\d)/)?.[1] || '',
    };
  }
  const obra = datosDelNombre('', carpeta).obra;
  return { obra: obra ? carpetaObra(obra) : '', tipo: '', serie: '', correlativo: '', anio: '' };
}

// datos: lo que la página usó para armar el mensaje (operación, orden, RUC...); pago: monto y fecha leídos del comprobante
function registrarEnvio(carpeta, nombre, destino, mensaje, datos, pago) {
  const ahora = new Date();
  if (anotarHuella(path.join(carpeta, nombre), { grupo: destino.nombre, id: destino.id, fecha: ahora.toLocaleString('es-PE'), archivo: nombre })) guardarHuellas();
  const d = { ...datosDelMensaje(mensaje), ...Object.fromEntries(Object.entries(datos || {}).filter(([, v]) => aTexto(v))) };
  const o = partesDeOrden([d.orden, nombre, pago?.referencia], carpeta);
  pendientesExcel.push({
    Fecha: ahora.toLocaleDateString('es-PE', { day: '2-digit', month: '2-digit', year: 'numeric' }),
    Hora: ahora.toLocaleTimeString('es-PE', { hour12: false }),
    Grupo: destino.nombre,
    'N° Operación': aTexto(d.operacion),
    Orden: aTexto(d.orden),
    Obra: o.obra,
    Tipo: o.tipo,
    Serie: o.serie,
    Correlativo: o.correlativo,
    'Año': o.anio,
    Referencia: aTexto(d.referencia),
    'Tipo doc': aTexto(d.tipoDoc),
    'RUC / DNI': aTexto(d.ruc),
    'Razón social': aTexto(d.razon),
    // "Doc. Identidad R - 2060..." no es un nombre: el banco no dio el titular
    Beneficiario: pareceNombre(d.beneficiario) ? aTexto(d.beneficiario) : '',
    Moneda: pago?.moneda || '',
    Monto: pago?.monto ?? '',
    'Fecha pago': pago?.fechaPago || '',
    Estado: 'Enviado',
    Archivo: nombre,
    Carpeta: carpetaParaExcel(carpeta),
    Mensaje: mensaje || '',
    'ID grupo': destino.id,
  });
  guardarPendientes();
  return escribirPendientes();
}

// Al iniciar, toma la huella de los PDFs del registro que aún existen con su nombre
{
  let nuevas = 0;
  for (const f of filasRegistro()) {
    if (sinTildes(f.Estado) !== 'enviado' || !f.Carpeta || !f.Archivo) continue;
    const ruta = path.join(carpetaDelExcel(aTexto(f.Carpeta)), aTexto(f.Archivo));
    if (anotarHuella(ruta, { grupo: aTexto(f.Grupo), id: aTexto(f['ID grupo']), fecha: `${aTexto(f.Fecha)} ${aTexto(f.Hora)}`.trim(), archivo: aTexto(f.Archivo) })) nuevas++;
  }
  if (nuevas) guardarHuellas();
}

// Reintenta cada 30 s las filas que no se pudieron escribir
setInterval(escribirPendientes, 30000);

// ---------- Detector de PDFs nuevos ----------
// Vigila la carpeta de envío de Tesorería y sus subcarpetas: cada PDF que aparece se anota como "nuevo".
// La página decide a qué grupo va (según la carpeta de la obra) y lo envía si todo cuadra. Nunca se mueve ni borra nada.

// Solo se envía lo que Tesorería pone aquí, en la carpeta de la obra; lo demás de 2026 no se toca ni se envía
const DETECTOR_RAIZ = path.resolve('C:/Users/Lucero/OneDrive - CLOUD PERU (1)/Tesoreria/2026/PARA ENVIAR WHATSAPP');
const ARCHIVO_DETECTOR = path.join(__dirname, 'detector.json');
// conocidos: PDFs que ya estaban (no se envían); nuevos: [{ ruta, detectado }]; grupos: { "029. Uchumarca": { id, nombre } }
// soloObra: basta con que la obra tenga grupo para enviar; el RUC y la verificación del pago no son obligatorios
// gruposPorSerie: obras con un grupo según la serie de la orden, ej. { "004. Valcer": { "1": { id, nombre }, "2": { id, nombre } } }
const detector = { conocidos: null, nuevos: [], grupos: {}, gruposPorSerie: {}, automatico: false, soloObra: true };
try {
  Object.assign(detector, JSON.parse(fs.readFileSync(ARCHIVO_DETECTOR, 'utf8')));
} catch {}
let conocidos = new Set(detector.conocidos || []);

function guardarDetector() {
  try {
    fs.writeFileSync(ARCHIVO_DETECTOR, JSON.stringify({ ...detector, conocidos: [...conocidos] }));
  } catch (e) {
    log('No pude guardar el detector:', e.message);
  }
}

const esPdf = (ruta) => /\.pdf$/i.test(ruta) && !path.basename(ruta).startsWith('~$');
// Carpeta de obra de un PDF: la primera carpeta dentro de la raíz, ej. "029. Uchumarca"
const obraDe = (ruta) => {
  const partes = path.relative(DETECTOR_RAIZ, ruta).split(path.sep);
  return partes.length > 1 ? partes[0] : '';
};
// Serie de la orden en el nombre del PDF: "004-OC-02-147-2026" → "2", "OS-001-162" → "1"
const serieDe = (ruta) => path.basename(ruta).match(/(?:^|[^A-Z])O[CS]-0*(\d{1,2})-\d/i)?.[1] || '';
// Grupo al que va un PDF: por la serie si su obra se reparte así, si no el de la obra
function grupoDelPdf(ruta) {
  const obra = obraDe(ruta), porSerie = detector.gruposPorSerie?.[obra];
  if (porSerie) return porSerie[serieDe(ruta)] || null;
  return detector.grupos[obra] || null;
}

function anotarNuevo(ruta) {
  if (!esPdf(ruta)) return;
  const clave = path.resolve(ruta).toLowerCase();
  if (conocidos.has(clave)) return;
  conocidos.add(clave);
  detector.nuevos.push({ ruta: path.resolve(ruta), detectado: Date.now() });
  guardarDetector();
  log(`📄 Nuevo PDF: ${path.relative(DETECTOR_RAIZ, ruta)}`);
}

// Si el PDF se borró o se le cambió el nombre antes de enviarse, deja de figurar como nuevo
function quitarNuevo(ruta) {
  const antes = detector.nuevos.length;
  detector.nuevos = detector.nuevos.filter((n) => !mismaCarpeta(n.ruta, ruta));
  if (detector.nuevos.length !== antes) guardarDetector();
}

function iniciarDetector() {
  if (!fs.existsSync(DETECTOR_RAIZ)) return log(`Detector apagado: no encontré la carpeta ${DETECTOR_RAIZ}`);
  let actuales = [];
  try {
    actuales = fs.readdirSync(DETECTOR_RAIZ, { recursive: true }).filter(esPdf).map((r) => path.join(DETECTOR_RAIZ, r));
  } catch (e) {
    log('Detector: no pude revisar la carpeta:', e.message);
  }
  if (detector.conocidos === null) {
    // Primera vez: lo que ya está en la carpeta no se toma como nuevo
    conocidos = new Set(actuales.map((r) => r.toLowerCase()));
    detector.conocidos = [];
    guardarDetector();
    log(`Detector activado: ${conocidos.size} PDF(s) que ya estaban no se tomarán como nuevos.`);
  } else {
    actuales.forEach(anotarNuevo); // los que llegaron mientras el bot estaba apagado
  }
  // awaitWriteFinish: espera a que el archivo termine de guardarse o sincronizarse con OneDrive.
  // No se escucha "unlink": OneDrive lo avisa al sincronizar aunque el archivo siga ahí.
  chokidar.watch(DETECTOR_RAIZ, { ignoreInitial: true, awaitWriteFinish: { stabilityThreshold: 5000, pollInterval: 1000 } })
    .on('add', anotarNuevo)
    .on('error', (e) => log('Detector:', e.message));
  // En carpetas de OneDrive Windows no siempre avisa de los archivos nuevos: se revisa toda la carpeta cada 30 s
  setInterval(escanearCarpeta, 30000);
  log(`Detector vigilando: ${DETECTOR_RAIZ}`);
}

// Los PDFs que aún no se conocen se anotan como nuevos; si el archivo es muy reciente se espera a que termine de guardarse
function escanearCarpeta() {
  let rutas;
  try {
    rutas = fs.readdirSync(DETECTOR_RAIZ, { recursive: true }).filter(esPdf).map((r) => path.join(DETECTOR_RAIZ, r));
  } catch (e) {
    return log('Detector: no pude revisar la carpeta:', e.message);
  }
  for (const r of rutas) {
    if (conocidos.has(r.toLowerCase())) continue;
    try {
      if (Date.now() - fs.statSync(r).mtimeMs < 10000) continue; // se toma en la próxima revisión
    } catch {
      continue;
    }
    anotarNuevo(r);
  }
}
// Crea la carpeta del mes (ej. "11. Noviembre") dentro de cada obra de la carpeta de envío; nunca borra nada
const MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Setiembre', 'Octubre', 'Noviembre', 'Diciembre'];
function crearCarpetaDelMes() {
  const hoy = new Date(), mes = `${String(hoy.getMonth() + 1).padStart(2, '0')}. ${MESES[hoy.getMonth()]}`;
  try {
    for (const e of fs.readdirSync(DETECTOR_RAIZ, { withFileTypes: true })) {
      const destino = path.join(DETECTOR_RAIZ, e.name, mes);
      if (!e.isDirectory() || e.name.startsWith('.') || fs.existsSync(destino)) continue;
      fs.mkdirSync(destino);
      log(`Carpeta del mes creada: ${path.join(e.name, mes)}`);
    }
  } catch (e) {
    log('No pude crear la carpeta del mes:', e.message);
  }
}
crearCarpetaDelMes();
setInterval(crearCarpetaDelMes, 3600000);
iniciarDetector();

app.get('/api/detector', (req, res) => {
  let obras = [];
  try {
    obras = fs.readdirSync(DETECTOR_RAIZ, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort((a, b) => a.localeCompare(b, 'es'));
  } catch {}
  const enviosPorCarpeta = new Map();
  // Los que ya no existen (borrados o renombrados) no se muestran, pero no se quitan por si vuelven
  const nuevos = detector.nuevos.filter((n) => fs.existsSync(n.ruta)).slice(-300).map((n) => {
    const carpeta = path.dirname(n.ruta), nombre = path.basename(n.ruta);
    if (!enviosPorCarpeta.has(carpeta)) enviosPorCarpeta.set(carpeta, enviosDeCarpeta(carpeta));
    const envios = [...(enviosPorCarpeta.get(carpeta)[nombre] || [])];
    for (const e of enviosPorHuella(n.ruta)) if (!envios.some((x) => x.id === e.id)) envios.push({ ...e, otroNombre: e.archivo !== nombre });
    return { ruta: n.ruta, carpeta, nombre, obra: obraDe(n.ruta), serie: serieDe(n.ruta), grupo: grupoDelPdf(n.ruta), detectado: n.detectado, envios };
  });
  res.json({ raiz: DETECTOR_RAIZ, automatico: detector.automatico, soloObra: detector.soloObra, grupos: detector.grupos, gruposPorSerie: detector.gruposPorSerie, obras, nuevos });
});

// Últimos envíos del registro (lo más reciente primero), para la vista previa de la pestaña del robot
app.get('/api/ultimos-envios', (req, res) => {
  const filas = filasRegistro().filter((f) => sinTildes(f.Estado) === 'enviado').slice(-10).reverse();
  res.json(filas.map((f) => ({
    fecha: aTexto(f.Fecha), hora: aTexto(f.Hora), grupo: aTexto(f.Grupo), id: aTexto(f['ID grupo']),
    archivo: aTexto(f.Archivo), mensaje: aTexto(f.Mensaje),
    ruta: f.Carpeta && f.Archivo ? path.join(carpetaDelExcel(aTexto(f.Carpeta)), aTexto(f.Archivo)) : '',
  })));
});

// Grupo de WhatsApp de una carpeta de obra (grupo: null para quitarlo)
app.post('/api/detector/grupo', (req, res) => {
  const { obra, grupo } = req.body || {};
  if (!obra) return res.status(400).json({ error: 'Falta la obra.' });
  if (grupo?.id) detector.grupos[obra] = { id: grupo.id, nombre: grupo.nombre };
  else delete detector.grupos[obra];
  guardarDetector();
  res.json({ ok: true });
});

app.post('/api/detector/automatico', (req, res) => {
  detector.automatico = !!req.body?.activo;
  guardarDetector();
  log(`Envío automático ${detector.automatico ? 'encendido' : 'apagado'}.`);
  res.json({ ok: true });
});

app.post('/api/detector/solo-obra', (req, res) => {
  detector.soloObra = !!req.body?.activo;
  guardarDetector();
  log(detector.soloObra ? 'Se enviará con solo la obra, aunque falten datos.' : 'Se exigirá RUC y pago verificado para enviar solo.');
  res.json({ ok: true });
});

// Quita un PDF de la lista de nuevos (el archivo no se toca)
app.post('/api/detector/quitar', (req, res) => {
  quitarNuevo(String(req.body?.ruta || ''));
  res.json({ ok: true });
});

// Reglas para que WhatsApp no tome los envíos como spam
const ANTISPAM = {
  pausa: [8, 15],            // segundos al azar entre un PDF y otro
  lote: [10, 15],            // tras cuántos envíos seguidos se toma un descanso
  descanso: [3 * 60, 5 * 60], // segundos de descanso
  limiteDiario: 100,         // envíos máximos por día desde esta cuenta
};
const alAzar = ([min, max]) => min + Math.floor(Math.random() * (max - min + 1));

// Envíos de hoy, guardados en un archivo para que el límite siga contando aunque se reinicie el bot
const ARCHIVO_CONTEO = path.join(__dirname, 'envios-por-dia.json');
const hoy = () => new Date().toLocaleDateString('en-CA'); // AAAA-MM-DD en hora local
function enviadosHoy() {
  try {
    const c = JSON.parse(fs.readFileSync(ARCHIVO_CONTEO, 'utf8'));
    return c.fecha === hoy() ? c.enviados : 0;
  } catch {
    return 0;
  }
}
function sumarEnvioDeHoy() {
  try {
    fs.writeFileSync(ARCHIVO_CONTEO, JSON.stringify({ fecha: hoy(), enviados: enviadosHoy() + 1 }));
  } catch (e) {
    log('No pude guardar el conteo de envíos:', e.message);
  }
}

let envio = null;

function resumenEnvio() {
  const limite = { hoy: enviadosHoy(), max: ANTISPAM.limiteDiario };
  if (!envio) return { limite };
  const { activo, destino, total, enviados, errores, actual, registro, espera } = envio;
  return { activo, destino, total, enviados, errores, actual, espera, limite, registro: registro.slice(-50) };
}

app.post('/api/enviar', requiereWhatsApp, (req, res) => {
  if (envio?.activo) return res.status(409).json({ error: 'Ya hay un envío en curso.' });

  const { carpeta, destino, mensajes, datos, automatico } = req.body || {};
  let { archivos } = req.body || {};
  if (!carpeta || !Array.isArray(archivos) || !archivos.length) return res.status(400).json({ error: 'Elige al menos un PDF.' });
  // Un envío automático nunca repite lo que ya figura en el registro (por si la página está abierta en dos pestañas)
  if (automatico && destino?.id) {
    const envios = enviosDeCarpeta(carpeta);
    archivos = archivos.filter((a) => ![...(envios[a] || []), ...enviosPorHuella(path.join(path.resolve(carpeta), a))].some((e) => e.id === destino.id));
    if (!archivos.length) return res.status(409).json({ error: 'Esos PDFs ya se enviaron a ese grupo.' });
    // Y solo al grupo que le toca a cada PDF
    archivos = archivos.filter((a) => grupoDelPdf(path.join(path.resolve(carpeta), a))?.id === destino.id);
    if (!archivos.length) return res.status(409).json({ error: 'Ese grupo no es el que les toca a esos PDFs.' });
  }
  if (!destino?.id) return res.status(400).json({ error: 'Elige un destino.' });
  // Solo nombres de archivo simples, dentro de la carpeta elegida
  if (archivos.some((a) => path.basename(a) !== a || !/\.pdf$/i.test(a))) return res.status(400).json({ error: 'Archivo no válido.' });
  const quedan = ANTISPAM.limiteDiario - enviadosHoy();
  if (archivos.length > quedan) {
    return res.status(409).json({
      error: quedan > 0
        ? `Hoy solo puedes enviar ${quedan} PDF(s) más (límite de ${ANTISPAM.limiteDiario} por día). Desmarca algunos y envía el resto mañana.`
        : `Ya llegaste al límite de ${ANTISPAM.limiteDiario} envíos de hoy. Envía el resto mañana para que WhatsApp no bloquee el número.`,
    });
  }

  envio = {
    activo: true,
    cancelar: false,
    destino,
    total: archivos.length,
    enviados: 0,
    errores: 0,
    actual: null,
    espera: null, // { tipo: 'pausa' | 'descanso', hasta }
    registro: [],
  };
  res.json({ ok: true });

  ejecutarEnvio(path.resolve(carpeta), archivos, destino, mensajes || {}, datos || {});
});

// Espera que se puede cortar con "Cancelar"
async function esperar(segundos, tipo) {
  envio.espera = { tipo, hasta: Date.now() + segundos * 1000 };
  while (Date.now() < envio.espera.hasta && !envio.cancelar) await new Promise((r) => setTimeout(r, 500));
  envio.espera = null;
}

app.post('/api/cancelar', (req, res) => {
  if (envio?.activo) envio.cancelar = true;
  res.json({ ok: true });
});

// El ritmo se lleva entre un envío y otro, así los envíos automáticos seguidos también respetan las pausas
const ritmo = { ultimo: 0, seguidos: 0, siguienteDescanso: alAzar(ANTISPAM.lote) };

// Antes de cada PDF: pausa al azar desde el anterior y, cada 10 a 15 envíos, un descanso de 3 a 5 minutos
async function pausaAntiSpam(anotar) {
  const pasaron = (Date.now() - ritmo.ultimo) / 1000;
  if (pasaron > 10 * 60) ritmo.seguidos = 0; // tras un rato sin enviar se empieza de cero
  if (ritmo.seguidos >= ritmo.siguienteDescanso) {
    const s = alAzar(ANTISPAM.descanso);
    anotar('info', `☕ Descanso de ${Math.round(s / 60)} min tras ${ritmo.seguidos} envíos, para que WhatsApp no lo tome como spam.`);
    await esperar(s - pasaron, 'descanso');
    ritmo.seguidos = 0;
    ritmo.siguienteDescanso = alAzar(ANTISPAM.lote);
  } else {
    const s = alAzar(ANTISPAM.pausa) - pasaron;
    if (s > 0) await esperar(s, 'pausa');
  }
  ritmo.seguidos++;
}

// mensajes: { "archivo.pdf": "texto que acompaña ese PDF" }
async function ejecutarEnvio(carpeta, archivos, destino, mensajes, datos) {
  const anotar = (tipo, texto) => {
    envio.registro.push({ hora: Date.now(), tipo, texto });
    log(texto);
  };
  anotar('info', `Enviando ${archivos.length} PDF(s) a ${destino.nombre}...`);
  let avisoExcel = false;

  try {
    for (let i = 0; i < archivos.length; i++) {
      if (envio.cancelar) {
        anotar('info', 'Envío cancelado.');
        break;
      }
      await pausaAntiSpam(anotar);
      if (envio.cancelar) {
        anotar('info', 'Envío cancelado.');
        break;
      }
      const nombre = archivos[i];
      envio.actual = nombre;
      try {
        // El monto y la fecha del pago se leen antes de enviar, para anotar el envío apenas salga
        let pago = null;
        try {
          pago = datosDelComprobante((await textoPdf(path.join(carpeta, nombre))).texto);
        } catch (e) {
          log(`No pude leer el monto de ${nombre}: ${e.message}`);
        }
        const media = MessageMedia.fromFilePath(path.join(carpeta, nombre));
        const caption = String(mensajes[nombre] || '').trim() || undefined;
        await client.sendMessage(destino.id, media, { caption, sendMediaAsDocument: true });
        envio.enviados++;
        sumarEnvioDeHoy();
        anotar('ok', `✅ ${nombre}`);
        if (!registrarEnvio(carpeta, nombre, destino, caption, datos[nombre], pago) && !avisoExcel) {
          avisoExcel = true;
          anotar('info', '📋 El Excel de registro está abierto: los envíos se anotarán en cuanto lo cierres.');
        }
      } catch (e) {
        envio.errores++;
        const conexionPerdida = ERROR_CONEXION.test(e?.message || '');
        // Se marca el envío como terminado antes de reconectar, para que la revisión periódica no lo espere
        if (conexionPerdida) envio.activo = false;
        anotar('error', `❌ ${nombre}: ${mensajeDeError(e)}`);
        if (conexionPerdida) {
          anotar('error', `Se detuvo el envío. Faltaron ${archivos.length - i - 1} PDF(s); vuelve a enviarlos cuando se reconecte.`);
          break;
        }
      }
      ritmo.ultimo = Date.now();
    }
  } catch (e) {
    anotar('error', `Error: ${e.message}`);
  }

  envio.actual = null;
  envio.activo = false;
  anotar('info', `Terminado: ${envio.enviados} enviado(s), ${envio.errores} error(es).`);
}

// Un error interno de WhatsApp Web no debe tumbar el servidor
process.on('unhandledRejection', (e) => log('Error no controlado:', e?.message || e));

// Solo accesible desde esta computadora
app.listen(PUERTO, '127.0.0.1', () => {
  log(`Abre en tu navegador: http://localhost:${PUERTO}`);
  exportarRegistroJson();
});
