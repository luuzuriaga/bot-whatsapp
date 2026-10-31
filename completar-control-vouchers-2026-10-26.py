# Vuelve a poner en CONTROL VOUCHERS los datos completados el 2026-10-26.
# Busca cada fila por el número de operación del Archivo (no por número de fila) y solo llena celdas vacías.
# Uso: python completar-control-vouchers-2026-10-26.py "ruta\CONTROL VOUCHERS 2026.xlsx"
import openpyxl, sys
f = sys.argv[1]
cambios = {
    '1021001.': {'Serie': '01', 'Beneficiario': 'FJRH SECURITY SAC'},
    '11755.': {'Tipo': 'OC', 'Serie': '01', 'Correlativo': '600'},
    '8839.': {'Ámbito': 'OBRA'},
}
wb = openpyxl.load_workbook(f)
ws = wb['Registro']
ix = {c.value: i + 1 for i, c in enumerate(ws[1])}
for pref, datos in cambios.items():
    filas = [r for r in range(2, ws.max_row + 1) if str(ws.cell(r, ix['Archivo']).value or '').startswith(pref)]
    if not filas:
        print(pref, 'no encontrado')
    for r in filas:
        for h, v in datos.items():
            c = ws.cell(r, ix[h])
            if c.value in (None, ''):
                c.value = v
                print(r, pref, h, '->', v)
            else:
                print(r, pref, h, 'ya tiene', repr(c.value))
wb.save(f)
print('guardado; tablas:', list(ws.tables.keys()))
