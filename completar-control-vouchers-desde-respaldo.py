# Copia a CONTROL VOUCHERS las celdas que están vacías ahí pero llenas en el respaldo local.
# Empareja filas por la columna Archivo; nunca cambia una celda que ya tiene valor.
# Uso: python completar-control-vouchers-desde-respaldo.py <destino.xlsx> <respaldo.xlsx>
import openpyxl, sys
dest, src = sys.argv[1], sys.argv[2]
ws_s = openpyxl.load_workbook(src)['Registro']
hs = {c.value: i + 1 for i, c in enumerate(ws_s[1])}
fuente = {}
for r in range(2, ws_s.max_row + 1):
    a = ws_s.cell(r, hs['Archivo']).value
    if a: fuente[a] = {h: ws_s.cell(r, i).value for h, i in hs.items()}
wb = openpyxl.load_workbook(dest)
ws = wb['Registro']
hd = {c.value: i + 1 for i, c in enumerate(ws[1])}
n = 0
for r in range(2, ws.max_row + 1):
    a = ws.cell(r, hd['Archivo']).value
    if a not in fuente: continue
    for h, i in hd.items():
        c = ws.cell(r, i)
        v = fuente[a].get(h)
        if c.value in (None, '') and v not in (None, ''):
            c.value = v; n += 1
wb.save(dest)
print('celdas completadas:', n, '| tablas:', list(ws.tables.keys()))
