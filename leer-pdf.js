// Lee el texto de un PDF con pdf.js. Las páginas sin texto (escaneadas o fotos) se leen con OCR (Tesseract, en español).

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const MODULOS = path.join(__dirname, 'node_modules');
const MAX_PAGINAS_OCR = 3; // el OCR tarda ~1,5 s por página, así que solo se leen las primeras páginas escaneadas

let pdfjs;
async function cargarPdfjs() {
  pdfjs ??= await import(pathToFileURL(path.join(MODULOS, 'pdfjs-dist/legacy/build/pdf.mjs')).href);
  return pdfjs;
}

// Un solo lector de OCR para todo el servidor; se crea la primera vez que hace falta
let ocr;
function lectorOcr() {
  ocr ??= require('tesseract.js').createWorker('spa', 1, {
    langPath: path.join(MODULOS, '@tesseract.js-data/spa/4.0.0_best_int'),
    cachePath: path.join(__dirname, '.ocr-cache'),
    gzip: true,
  }).catch((e) => {
    ocr = null;
    throw e;
  });
  return ocr;
}

async function ocrDePagina(pagina) {
  const { createCanvas } = require('@napi-rs/canvas');
  const vista = pagina.getViewport({ scale: 2.5 });
  const lienzo = createCanvas(Math.ceil(vista.width), Math.ceil(vista.height));
  const ctx = lienzo.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, lienzo.width, lienzo.height);
  await pagina.render({ canvasContext: ctx, viewport: vista }).promise;
  const { data } = await (await lectorOcr()).recognize(lienzo.toBuffer('image/png'));
  return data.text;
}

// → { texto, paginas, ocr: true si alguna página se leyó con OCR }
async function leerPdf(ruta) {
  const { getDocument } = await cargarPdfjs();
  const doc = await getDocument({
    data: new Uint8Array(fs.readFileSync(ruta)),
    verbosity: 0,
    isEvalSupported: false,
    standardFontDataUrl: path.join(MODULOS, 'pdfjs-dist/standard_fonts').replace(/\\/g, '/') + '/',
  }).promise;
  try {
    const partes = [];
    let conOcr = 0;
    for (let n = 1; n <= doc.numPages; n++) {
      const pagina = await doc.getPage(n);
      let texto = (await pagina.getTextContent()).items.map((i) => i.str + (i.hasEOL ? '\n' : ' ')).join('');
      if (texto.replace(/\s/g, '').length < 25 && conOcr < MAX_PAGINAS_OCR) {
        texto = await ocrDePagina(pagina);
        conOcr++;
      }
      partes.push(texto);
    }
    const texto = partes.join('\n').split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
    return { texto, paginas: doc.numPages, ocr: conOcr > 0 };
  } finally {
    await doc.destroy();
  }
}

module.exports = { leerPdf };
