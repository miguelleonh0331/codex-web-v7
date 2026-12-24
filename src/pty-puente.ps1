# Pseudo-terminal de Windows (ConPTY) para src/terminal.js: el equivalente de
# pty-puente.py en Linux. Sin modulos nativos: PowerShell 5.1 viene con Windows.
#
# Habla con node por una tuberia con nombre y no por stdin, porque powershell.exe
# se queda con lo que le llega por stdin.
#   node -> puente: [tipo 1 byte][largo 4 bytes LE][datos]; tipo 0 = teclas,
#                   tipo 1 = tamano (columnas y filas, 2 bytes LE cada una).
#   puente -> node: la salida de la consola tal cual (UTF-8 con secuencias VT).
# Si la tuberia se cierra, se cierra la consola con todo lo que lanzo.
param([string]$Tuberia, [int]$Cols, [int]$Rows)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class PuentePty {
  [StructLayout(LayoutKind.Sequential)] struct COORD { public short X, Y; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct STARTUPINFO {
    public int cb; public string a, b, c; public int d, e, f, g, h, i, j, dwFlags; public short k, l;
    public IntPtr m, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct STARTUPINFOEX { public STARTUPINFO si; public IntPtr lista; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int pid, tid; }

  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CreatePipe(out SafeFileHandle r, out SafeFileHandle w, IntPtr sa, int n);
  [DllImport("kernel32.dll")] static extern int CreatePseudoConsole(COORD s, SafeFileHandle i, SafeFileHandle o, uint f, out IntPtr h);
  [DllImport("kernel32.dll")] static extern int ResizePseudoConsole(IntPtr h, COORD s);
  [DllImport("kernel32.dll")] static extern void ClosePseudoConsole(IntPtr h);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(IntPtr l, int n, int f, ref IntPtr t);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool UpdateProcThreadAttribute(IntPtr l, uint f, IntPtr a, IntPtr v, IntPtr t, IntPtr p, IntPtr r);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool hereda, uint flags, IntPtr env, string dir, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out int c);
  [DllImport("kernel32.dll")] static extern bool SetConsoleCtrlHandler(IntPtr h, bool ignorar);

  static IntPtr consola = IntPtr.Zero;
  static readonly object cerrojo = new object();

  static void Cerrar() {
    IntPtr h;
    lock (cerrojo) { h = consola; consola = IntPtr.Zero; }
    if (h != IntPtr.Zero) ClosePseudoConsole(h);   // cuelga el shell y lo que cuelgue de el
  }

  static bool Leer(Stream s, byte[] b, int n) {
    for (int p = 0; p < n; ) { int k = s.Read(b, p, n - p); if (k <= 0) return false; p += k; }
    return true;
  }

  static void Teclas(Stream red, Stream entrada) {
    byte[] cab = new byte[5];
    try {
      while (Leer(red, cab, 5)) {
        int n = BitConverter.ToInt32(cab, 1);
        if (n < 0 || n > 16 * 1024 * 1024) break;
        byte[] d = new byte[n];
        if (!Leer(red, d, n)) break;
        if (cab[0] == 0) { entrada.Write(d, 0, n); entrada.Flush(); }
        else if (cab[0] == 1 && n == 4) {
          COORD t; t.X = BitConverter.ToInt16(d, 0); t.Y = BitConverter.ToInt16(d, 2);
          lock (cerrojo) { if (consola != IntPtr.Zero) ResizePseudoConsole(consola, t); }
        }
      }
    } catch (IOException) { } catch (ObjectDisposedException) { }
    Cerrar();
  }

  static void Salida(Stream consolaSale, Stream red) {
    byte[] b = new byte[65536];
    bool vivo = true;
    try {
      for (int n; (n = consolaSale.Read(b, 0, b.Length)) > 0; ) {
        // Aunque node ya no escuche hay que seguir leyendo: si no, el cierre se bloquea.
        if (vivo) try { red.Write(b, 0, n); red.Flush(); } catch (IOException) { vivo = false; } catch (ObjectDisposedException) { vivo = false; }
      }
    } catch (IOException) { }
  }

  public static int Correr(string tuberia, int cols, int rows, string shell) {
    // Asincrona: con una tuberia sincrona, leer y escribir a la vez se bloquean entre si.
    NamedPipeClientStream red = new NamedPipeClientStream(".", tuberia, PipeDirection.InOut, PipeOptions.Asynchronous);
    red.Connect(10000);

    SafeFileHandle entraL, entraE, saleL, saleE;
    if (!CreatePipe(out entraL, out entraE, IntPtr.Zero, 0) || !CreatePipe(out saleL, out saleE, IntPtr.Zero, 0)) throw new Win32Exception();
    COORD t; t.X = (short)cols; t.Y = (short)rows;
    int hr = CreatePseudoConsole(t, entraL, saleE, 0, out consola);
    if (hr != 0) throw new Win32Exception(hr);
    entraL.Dispose(); saleE.Dispose();

    IntPtr tam = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref tam);
    STARTUPINFOEX si = new STARTUPINFOEX();
    si.si.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
    si.si.dwFlags = 0x100;   // STARTF_USESTDHANDLES a cero: que no herede los de node, sino los de la consola
    si.lista = Marshal.AllocHGlobal(tam);
    if (!InitializeProcThreadAttributeList(si.lista, 1, 0, ref tam)) throw new Win32Exception();
    if (!UpdateProcThreadAttribute(si.lista, 0, (IntPtr)0x20016, consola, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero)) throw new Win32Exception();

    Environment.SetEnvironmentVariable("PSExecutionPolicyPreference", null);   // era solo para este puente
    SetConsoleCtrlHandler(IntPtr.Zero, false);   // "ignorar Ctrl+C" se hereda de quien arranco node
    PROCESS_INFORMATION pi;
    if (!CreateProcessW(null, new StringBuilder("\"" + shell + "\""), IntPtr.Zero, IntPtr.Zero, false, 0x80000, IntPtr.Zero, null, ref si, out pi)) throw new Win32Exception();

    Thread sale = new Thread(delegate() { Salida(new FileStream(saleL, FileAccess.Read, 1), red); });
    Thread entra = new Thread(delegate() { Teclas(red, new FileStream(entraE, FileAccess.Write, 1)); });
    sale.IsBackground = entra.IsBackground = true;
    sale.Start(); entra.Start();

    WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);
    int codigo; GetExitCodeProcess(pi.hProcess, out codigo);
    Cerrar();
    sale.Join(2000);
    try { red.WaitForPipeDrain(); } catch (Exception) { }
    red.Dispose();
    return codigo;
  }
}
'@
$shell = if ($env:ComSpec) { $env:ComSpec } else { "$env:SystemRoot\System32\cmd.exe" }
$codigo = [PuentePty]::Correr($Tuberia, $Cols, $Rows, $shell)
[Environment]::Exit($codigo)
