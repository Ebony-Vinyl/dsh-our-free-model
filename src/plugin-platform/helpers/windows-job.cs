// OFM-owned supervisor. Win32 job ownership follows the audited OFM acceptance
// runner in contracts/ofm-native/job-runner.cs, with host-handle monitoring,
// suspended assignment, process/memory limits and private PID handoff added here.
// This owns a process tree; it is not an operating-system security sandbox.
using System;
using System.IO;
using System.Text;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class OfmHelperProcessOwner {
    [StructLayout(LayoutKind.Sequential)] struct Counters { public ulong a, b, c, d, e, f; }
    [StructLayout(LayoutKind.Sequential)] struct BasicLimits {
        public long processTime, jobTime;
        public uint flags;
        public UIntPtr minWorkingSet, maxWorkingSet;
        public uint activeProcesses;
        public UIntPtr affinity;
        public uint priority, scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] struct Limits {
        public BasicLimits basic;
        public Counters counters;
        public UIntPtr processMemory, jobMemory, peakProcessMemory, peakJobMemory;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Startup {
        public uint cb;
        public string reserved, desktop, title;
        public uint x, y, width, height, charsX, charsY, fill, flags;
        public ushort show, reservedSize;
        public IntPtr reservedPointer, stdin, stdout, stderr;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr process, thread; public uint pid, tid; }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int type, ref Limits limits, uint size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcess(string application, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string directory, ref Startup startup, out ProcessInfo info);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool all, uint timeout);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int kind);

    static string Quote(string input) {
        var text = new StringBuilder("\""); int slashes = 0;
        foreach (char ch in input) {
            if (ch == '\\') { slashes++; continue; }
            if (ch == '"') text.Append('\\', slashes * 2 + 1).Append('"');
            else text.Append('\\', slashes).Append(ch);
            slashes = 0;
        }
        return text.Append('\\', slashes * 2).Append('"').ToString();
    }
    public static int Run(string executable, string[] args, string directory, int hostPid, string ownerFile, uint maxProcesses, ulong maxMemoryBytes) {
        IntPtr job = IntPtr.Zero, host = IntPtr.Zero;
        ProcessInfo child = new ProcessInfo();
        bool assigned = false;
        try {
            host = OpenProcess(0x00100000, false, hostPid); // SYNCHRONIZE, identity stays bound even if PID is later reused.
            if (host == IntPtr.Zero) throw new Win32Exception();
            job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) throw new Win32Exception();
            var limits = new Limits();
            limits.basic.flags = 0x2000 | 0x8 | 0x100; // KILL_ON_JOB_CLOSE | ACTIVE_PROCESS | PROCESS_MEMORY
            limits.basic.activeProcesses = maxProcesses;
            limits.processMemory = new UIntPtr(maxMemoryBytes);
            if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(limits))) throw new Win32Exception();
            var startup = new Startup(); startup.cb = (uint)Marshal.SizeOf(startup);
            startup.flags = 0x100; startup.stdin = GetStdHandle(-10); startup.stdout = GetStdHandle(-11); startup.stderr = GetStdHandle(-12);
            var command = new StringBuilder(Quote(executable)); foreach (string arg in args) command.Append(' ').Append(Quote(arg));
            if (!CreateProcess(executable, command, IntPtr.Zero, IntPtr.Zero, true, 0x08000004, IntPtr.Zero, directory, ref startup, out child)) throw new Win32Exception();
            if (!AssignProcessToJobObject(job, child.process)) throw new Win32Exception();
            assigned = true;
            File.WriteAllText(ownerFile, child.pid.ToString());
            if (ResumeThread(child.thread) == 0xffffffff) throw new Win32Exception();
            uint reason = WaitForMultipleObjects(2, new IntPtr[] { child.process, host }, false, 0xffffffff);
            if (reason == 1) return 125; // Host exited: closing job below kills the helper and descendants.
            if (reason != 0) throw new Win32Exception();
            uint code; if (!GetExitCodeProcess(child.process, out code)) throw new Win32Exception();
            return unchecked((int)code);
        } finally {
            if (child.process != IntPtr.Zero && !assigned) TerminateProcess(child.process, 127);
            if (job != IntPtr.Zero) CloseHandle(job); // Also kills descendants after direct helper exit.
            if (child.thread != IntPtr.Zero) CloseHandle(child.thread);
            if (child.process != IntPtr.Zero) CloseHandle(child.process);
            if (host != IntPtr.Zero) CloseHandle(host);
        }
    }
}
