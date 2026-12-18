$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class CopseInteractiveStation {
  [StructLayout(LayoutKind.Sequential)]
  private struct Flags { public int Inherit; public int Reserved; public uint Value; }
  [DllImport("user32.dll")] private static extern IntPtr GetProcessWindowStation();
  [DllImport("user32.dll", EntryPoint="GetUserObjectInformationW", SetLastError=true)]
  private static extern bool GetFlags(IntPtr h, int index, out Flags flags, int length, out uint needed);
  [DllImport("user32.dll", EntryPoint="GetUserObjectInformationW", CharSet=CharSet.Unicode, SetLastError=true)]
  private static extern bool GetName(IntPtr h, int index, StringBuilder name, int length, out uint needed);
  [DllImport("user32.dll")] private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] private static extern bool CloseDesktop(IntPtr h);
  [DllImport("user32.dll")] private static extern IntPtr GetThreadDesktop(uint thread);
  [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
  private static string Name(IntPtr handle) {
    if (handle == IntPtr.Zero) return null;
    var name = new StringBuilder(256); uint n;
    return GetName(handle, 2, name, name.Capacity * 2, out n) ? name.ToString() : null;
  }
  public static bool StationVisible() {
    Flags flags; uint n;
    return GetFlags(GetProcessWindowStation(), 1, out flags, Marshal.SizeOf(typeof(Flags)), out n)
      && (flags.Value & 1) != 0;
  }
  public static bool IsInputDesktop() {
    var input = OpenInputDesktop(0, false, 1);
    if (input == IntPtr.Zero) return false;
    try {
      var currentName = Name(GetThreadDesktop(GetCurrentThreadId()));
      return currentName != null && currentName == Name(input);
    } finally { CloseDesktop(input); }
  }
}
'@
$visible = [CopseInteractiveStation]::StationVisible()
$input = [CopseInteractiveStation]::IsInputDesktop()
$interactive = [Environment]::UserInteractive
Write-Host "windows-terminal-4715 desktop preflight interactive=$interactive visibleStation=$visible ownsInputDesktop=$input"
if (!$interactive -or !$visible -or !$input) {
  throw 'Hosted runner has no verified input desktop for a foreground Electron test.'
}
