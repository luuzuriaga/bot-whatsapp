// Bot: vigila una carpeta local y envía los archivos nuevos a un grupo de WhatsApp.
// Usa whatsapp-web.js (no oficial). Úsalo preferiblemente con un número secundario.

const fs = require('fs');
const path = require('path');
const chokidar = require('chokidar');
const qrcode = require('qrcode-terminal');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const SOLO_LISTAR_GRUPOS = process.argv.includes('--grupos');

const carpeta = path.resolve(config.carpeta);
const carpetaEnviados = path.join(carpeta, 'enviados');
const espera = (config.segundosEntreEnvios ?? 3) * 1000;

// Archivos temporales que nunca se deben enviar
const IGNORAR = [/^~\$/, /^\./, /\.tmp$/i, /\.crdownload$/i, /\.part$/i, /\.partial$/i, /desktop\.ini$/i];

function log(...args) {
  const hora = new Date().toLocaleString('es-PE');
  console.log(`[${hora}]`, ...args);
}

const client = new Client({
  authStrategy: new LocalAuth({ dataPath: path.join(__dirname, '.sesion') }),
  puppeteer: { headless: true, args: ['--no-sandbox'] },
});

client.on('qr', (qr) => {
  log('Escanea este código QR con WhatsApp → Dispositivos vinculados → Vincular dispositivo:');
  qrcode.generate(qr, { small: true });
});

client.on('authenticated', () => log('Sesión autenticada.'));
client.on('auth_failure', (m) => log('Error de autenticación:', m));
client.on('disconnected', (r) => {
  log('Desconectado:', r, '— reintentando en 10 s...');
  setTimeout(() => client.initialize(), 10000);
});

client.on('ready', async () => {
  log('WhatsApp listo.');
  const chats = await client.getChats();
  const grupos = chats.filter((c) => c.isGroup);

  if (SOLO_LISTAR_GRUPOS) {
    console.log('\nTus grupos:');
    grupos.forEach((g) => console.log(' -', g.name));
    console.log('\nCopia el nombre exacto en config.json → "nombreGrupo".');
    await client.destroy();
    process.exit(0);
  }

  const grupo = grupos.find((g) => g.name.trim() === config.nombreGrupo.trim());
  if (!grupo) {
    log(`No encontré el grupo "${config.nombreGrupo}". Ejecuta "npm run grupos" para ver los nombres.`);
    process.exit(1);
  }
  log(`Grupo encontrado: ${grupo.name}`);

  if (!fs.existsSync(carpeta)) fs.mkdirSync(carpeta, { recursive: true });
  if (config.moverEnviados && !fs.existsSync(carpetaEnviados)) fs.mkdirSync(carpetaEnviados);

  iniciarVigilancia(grupo.id._serialized);
});

// Cola para enviar de uno en uno y no saturar WhatsApp
const cola = [];
let procesando = false;

async function procesarCola(grupoId) {
  if (procesando) return;
  procesando = true;
  while (cola.length) {
    const archivo = cola.shift();
    try {
      if (!fs.existsSync(archivo)) continue;
      const nombre = path.basename(archivo);
      const media = MessageMedia.fromFilePath(archivo);
      const caption = (config.mensaje || '').replace('{nombre}', nombre);

      await client.sendMessage(grupoId, media, {
        caption,
        sendMediaAsDocument: config.enviarComoDocumento !== false,
      });
      log(`✅ Enviado: ${nombre}`);

      if (config.moverEnviados) {
        let destino = path.join(carpetaEnviados, nombre);
        if (fs.existsSync(destino)) {
          const ext = path.extname(nombre);
          destino = path.join(carpetaEnviados, `${path.basename(nombre, ext)}_${Date.now()}${ext}`);
        }
        fs.renameSync(archivo, destino);
      }
    } catch (err) {
      log(`❌ Error enviando ${archivo}:`, err.message);
    }
    await new Promise((r) => setTimeout(r, espera));
  }
  procesando = false;
}

function iniciarVigilancia(grupoId) {
  const watcher = chokidar.watch(carpeta, {
    ignoreInitial: true,          // no reenvía lo que ya estaba en la carpeta
    depth: 0,                     // solo la carpeta principal, no subcarpetas
    ignored: (p) => p.startsWith(carpetaEnviados) || IGNORAR.some((rx) => rx.test(path.basename(p))),
    awaitWriteFinish: {           // espera a que el archivo termine de copiarse
      stabilityThreshold: 2000,
      pollInterval: 300,
    },
  });

  watcher.on('add', (archivo) => {
    log(`Nuevo archivo detectado: ${path.basename(archivo)}`);
    cola.push(archivo);
    procesarCola(grupoId);
  });

  log(`Vigilando: ${carpeta}`);
  log('Deja esta ventana abierta. Ctrl + C para detener.');
}

client.initialize();
