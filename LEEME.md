# Bot: carpeta → grupo de WhatsApp

Cada archivo nuevo que pongas en una carpeta se envía automáticamente a un grupo de WhatsApp.

## Requisitos
- **Node.js 18 o superior**: descárgalo de https://nodejs.org (versión LTS).
- Un celular con WhatsApp que sea **miembro del grupo**. Si puedes, usa un número secundario: es un método no oficial y WhatsApp podría bloquear el número.

## Instalación (una sola vez)
1. Copia la carpeta `bot-whatsapp` a tu compu.
2. Abre una terminal en esa carpeta (en Windows: clic derecho → "Abrir en Terminal").
3. Ejecuta:
   ```
   npm install
   ```
   La instalación tarda unos minutos porque descarga un navegador interno.

## Configuración
1. Ejecuta `npm run grupos`. La primera vez aparece un **código QR**: escanéalo desde WhatsApp → *Dispositivos vinculados* → *Vincular dispositivo*.
2. El bot muestra la lista de tus grupos. Copia el nombre exacto del que quieres usar.
3. Abre `config.json` y completa:
   - `carpeta`: la ruta de la carpeta que se vigilará, con barras `/`. Ejemplo: `C:/Users/Juan/Documents/ParaEnviar`.
   - `nombreGrupo`: el nombre exacto del grupo.
   - `mensaje`: el texto que acompaña cada archivo. `{nombre}` se reemplaza por el nombre del archivo.
   - `enviarComoDocumento`: si es `true`, las fotos se envían como documento y sin compresión. Si es `false`, se envían como imagen normal.
   - `moverEnviados`: si es `true`, cada archivo enviado se mueve a la subcarpeta `enviados` para que no se repita.
   - `segundosEntreEnvios`: la pausa entre un archivo y otro. Una pausa evita que WhatsApp lo detecte como spam.

## Uso
```
npm start
```
Deja la ventana abierta. Cualquier archivo que copies o guardes en la carpeta se enviará al grupo. Para detener el bot, presiona `Ctrl + C`.

La sesión se guarda en `.sesion`, así que no tendrás que escanear el QR otra vez. Si alguna vez falla la conexión, borra esa carpeta y vuelve a escanear.

## Interfaz web (envío manual de PDFs)
```
npm run web
```
Abre http://localhost:3210 y sigue los pasos:
1. Escanea el QR con WhatsApp.
2. Elige la carpeta y marca los PDFs que quieres enviar. No se mueven ni se borran, así que puedes reenviarlos cuando quieras.
3. Arma el resumen. Define qué datos sacar del texto de cada PDF (por ejemplo, "Proveedor" se busca después de `Proveedor:`) y escribe la plantilla del mensaje con `{archivo}` y `{NombreDelDato}`. Revisa el resumen de cada PDF y corrígelo si hace falta.
   El proveedor se busca solo: el bot toma la OC/OS del nombre del PDF (ej. `029-OC-01-518-2026`; la obra sale del nombre o de la carpeta `029. Uchumarca`) y la ubica en la hoja *Expedientes* de los Excel `Control Documentario*.xlsx` de COMPRAS, LOGISTICA CENTRAL, LOGISTICA EQUIPOS y LOGISTICA UCHUMARCA. Si no la encuentra pero el nombre trae un RUC, busca la razón social por ese RUC. Si el nombre trae un DNI de 8 dígitos (persona natural), lo busca tal cual o dentro de un RUC 10 (10 + DNI + dígito). En la plantilla puedes usar `{Proveedor}`, `{RUC}` (el número de RUC o DNI), `{TipoDoc}` (dice "RUC" o "DNI"), `{Orden}` y `{Concepto}`. Si la orden no está en los Excel, la busca en su carpeta de OneDrive (`<OBRA>\PAGO o AUTORIZACION\OC u OS\OC 583`): lee el PDF de la orden (`Proveedor:` y `Ruc o Dni:`) o los otros pagos de esa orden que tienen el RUC o DNI en el nombre. Nunca mezcla series: la OS B-01-24 no es la OS 001-24.
   Del comprobante del banco saca el **Beneficiario** (`{Beneficiario}`, el titular de la cuenta a la que se pagó) y lo verifica: si la cuenta coincide con la de la OC/OS o el nombre con el del proveedor, sale ✓; si no, sale un aviso ⚠️. Si el nombre del PDF no trae la orden, la toma de la "Referencia" del comprobante.
   Los PDFs escaneados (sin texto) se leen con OCR en español; tarda unos segundos por página.
   El nombre del archivo se separa así: `11492. 029-OC-01-518-2026_3ER PAGO CONCRETOGOVIZA_20542466929` → `{Operacion}` = 11492, `{Orden}` = 029-OC-01-518-2026, `{Referencia}` = 3ER PAGO CONCRETOGOVIZA (el RUC o DNI del final no entra en la referencia; si el nombre no la trae, se usa la "Referencia" del comprobante). Si el nombre no trae el N° de operación, se toma del comprobante. `{Beneficiario}` no se repite en el mensaje cuando es el mismo proveedor.
   Si un dato no se encuentra, esa línea no se incluye en el mensaje. Las carpetas se cambian en `CARPETAS_EXCEL`, dentro de `server.js`.
4. Elige el destino: tú mismo (para pruebas), un número o cualquiera de tus contactos o grupos.
5. Revisa la vista previa y presiona **Enviar**.

### Protección anti-bloqueo
El envío sigue estas reglas para que WhatsApp no lo tome como spam (se cambian en `ANTISPAM`, dentro de `server.js`):
- Pausa al azar de 8 a 15 s entre un PDF y otro.
- Descanso de 3 a 5 min cada 10 a 15 envíos (el número cambia al azar).
- Máximo 100 envíos por día. El conteo se guarda en `envios-por-dia.json` y sigue contando aunque reinicies el bot; si un envío lo supera, no empieza.
- Cada mensaje es distinto porque lleva su N° de operación, orden, concepto y proveedor.
- "Cancelar" corta también las pausas y los descansos.

No ejecutes `npm run web` y `npm start` al mismo tiempo, porque usan la misma sesión de WhatsApp.

## Notas
- Los archivos que ya estaban en la carpeta al iniciar el bot **no** se envían, solo los nuevos.
- Se ignoran los archivos temporales, como los `~$` de Word o las descargas incompletas.
- La compu tiene que estar encendida y con el bot corriendo para que se envíen los archivos.
- Si quieres que el bot arranque solo al prender la compu, puedes usar `pm2`. Pídemelo y te explico cómo.
