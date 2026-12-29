param([string]$NodePath, [string]$ServerPath, [string]$Project, [string]$Service)
$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.ComponentModel;
public static class TestJob {
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] data, int size);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    public static void Attach(IntPtr process) {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        const int JobObjectExtendedLimitInformation = 9;
        const uint KillOnJobClose = 0x2000;
        byte[] limits = new byte[IntPtr.Size == 8 ? 144 : 112];
        BitConverter.GetBytes(KillOnJobClose).CopyTo(limits, 16);
        if (job == IntPtr.Zero ||
            !SetInformationJobObject(job, JobObjectExtendedLimitInformation, limits, limits.Length) ||
            !AssignProcessToJobObject(job, process))
            throw new Win32Exception();
    }
}
"@
[TestJob]::Attach([System.Diagnostics.Process]::GetCurrentProcess().Handle)
& $NodePath --experimental-strip-types (Join-Path $PSScriptRoot "agentClient.ts") $ServerPath $Project $Service
