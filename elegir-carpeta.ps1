# Abre la ventana de Windows para elegir una carpeta e imprime su ruta (nada si se cancela).
# La carpeta inicial llega en la variable de entorno CARPETA_INICIAL.

[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms

# Ventana moderna (la misma del Explorador de Windows) en modo "elegir carpeta"
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class SelectorCarpeta {
    [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
    class FileOpenDialogRCW { }

    [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IFileDialog {
        [PreserveSig] int Show(IntPtr parent);
        void SetFileTypes(uint c, IntPtr f);
        void SetFileTypeIndex(uint i);
        void GetFileTypeIndex(out uint i);
        void Advise(IntPtr e, out uint c);
        void Unadvise(uint c);
        void SetOptions(uint fos);
        void GetOptions(out uint fos);
        void SetDefaultFolder(IShellItem si);
        void SetFolder(IShellItem si);
        void GetFolder(out IShellItem si);
        void GetCurrentSelection(out IShellItem si);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string n);
        void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string n);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string t);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string t);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string t);
        void GetResult(out IShellItem si);
    }

    [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellItem {
        void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
        void GetParent(out IShellItem si);
        void GetDisplayName(uint sigdn, [MarshalAs(UnmanagedType.LPWStr)] out string name);
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    static extern void SHCreateItemFromParsingName(string path, IntPtr pbc, ref Guid riid, out IShellItem item);

    public static string Elegir(string titulo, string inicial, IntPtr dueno) {
        var d = (IFileDialog)new FileOpenDialogRCW();
        uint opciones;
        d.GetOptions(out opciones);
        d.SetOptions(opciones | 0x20 | 0x40); // FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM
        d.SetTitle(titulo);
        d.SetOkButtonLabel("Elegir esta carpeta");
        if (!string.IsNullOrEmpty(inicial) && System.IO.Directory.Exists(inicial)) {
            try {
                Guid g = typeof(IShellItem).GUID;
                IShellItem si;
                SHCreateItemFromParsingName(inicial, IntPtr.Zero, ref g, out si);
                d.SetFolder(si);
            } catch { }
        }
        if (d.Show(dueno) != 0) return null; // cancelado
        IShellItem r;
        d.GetResult(out r);
        string ruta;
        r.GetDisplayName(0x80058000, out ruta); // SIGDN_FILESYSPATH
        return ruta;
    }
}
'@

# Ventana invisible "siempre encima" para que el diálogo aparezca al frente del navegador
$dueno = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }
$titulo = 'Elige la carpeta con tus PDFs'

try {
    $ruta = [SelectorCarpeta]::Elegir($titulo, $env:CARPETA_INICIAL, $dueno.Handle)
} catch {
    # Respaldo: ventana clásica de carpetas
    $d = New-Object System.Windows.Forms.FolderBrowserDialog
    $d.Description = $titulo
    if ($env:CARPETA_INICIAL -and (Test-Path $env:CARPETA_INICIAL)) { $d.SelectedPath = $env:CARPETA_INICIAL }
    $ruta = if ($d.ShowDialog($dueno) -eq 'OK') { $d.SelectedPath } else { $null }
}

if ($ruta) { $ruta }
