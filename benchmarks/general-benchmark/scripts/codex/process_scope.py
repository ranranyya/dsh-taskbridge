"""Own every child of a benchmark CLI turn until it exits."""

from contextlib import contextmanager
import ctypes
import os
import signal
import subprocess
import sys
import time


if os.name == 'nt':
    from ctypes import wintypes as win

    kernel = ctypes.WinDLL('kernel32', use_last_error=True)

    def binding(name, result, *args):
        function = getattr(kernel, name)
        function.restype = result
        function.argtypes = args
        return function

    create_job = binding('CreateJobObjectW', win.HANDLE, win.LPVOID, win.LPCWSTR)
    set_info = binding('SetInformationJobObject', win.BOOL, win.HANDLE, win.INT, win.LPVOID, win.DWORD)
    assign = binding('AssignProcessToJobObject', win.BOOL, win.HANDLE, win.HANDLE)
    terminate_job = binding('TerminateJobObject', win.BOOL, win.HANDLE, win.UINT)
    close_handle = binding('CloseHandle', win.BOOL, win.HANDLE)
    query = binding('QueryInformationJobObject', win.BOOL, win.HANDLE, win.INT, win.LPVOID, win.DWORD, win.LPVOID)
    open_process = binding('OpenProcess', win.HANDLE, win.DWORD, win.BOOL, win.DWORD)
    in_job = binding('IsProcessInJob', win.BOOL, win.HANDLE, win.HANDLE, ctypes.POINTER(win.BOOL))
    wait_handle = binding('WaitForSingleObject', win.DWORD, win.HANDLE, win.DWORD)

    BASIC_ACCOUNTING = 1
    PROCESS_ID_LIST = 3
    PROCESS_WAIT_AND_QUERY = 0x100000 | 0x1000  # SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
    ERROR_INVALID_PARAMETER = 87
    ERROR_MORE_DATA = 234
    WAIT_OBJECT_0 = 0
    WAIT_TIMEOUT = 258
    EXIT_GRACE_SECONDS = 1
    STOP_TIMEOUT_SECONDS = 10
    UNCONFIRMED_EXIT = 'The CLI subprocess group has not confirmed exit'

    class BasicLimit(ctypes.Structure):
        _fields_ = [('perProcessTime', ctypes.c_int64), ('perJobTime', ctypes.c_int64), ('flags', win.DWORD),
                    ('minWorkingSet', ctypes.c_size_t), ('maxWorkingSet', ctypes.c_size_t), ('activeLimit', win.DWORD),
                    ('affinity', ctypes.c_size_t), ('priority', win.DWORD), ('schedule', win.DWORD)]

    class ExtendedLimit(ctypes.Structure):
        _fields_ = [('basic', BasicLimit), ('io', ctypes.c_uint64 * 6), ('memory', ctypes.c_size_t * 4)]

    class Accounting(ctypes.Structure):
        _fields_ = [('times', ctypes.c_int64 * 4), ('pageFaults', win.DWORD), ('total', win.DWORD),
                    ('active', win.DWORD), ('terminated', win.DWORD)]

    # The gate process starts no children until the parent has placed it in its job.
    GATE = (
        'import subprocess,sys; '
        'sys.stdin.buffer.read(1) == b"1" or sys.exit(1); '
        'prompt=open(sys.argv[1],"rb"); '
        'sys.exit(subprocess.run(sys.argv[2:],stdin=prompt).returncode)'
    )

    def job_process_ids(job):
        capacity = 16
        counts_type = win.DWORD * 2
        offset = ctypes.sizeof(counts_type)
        while True:
            ids_type = ctypes.c_size_t * capacity
            data = ctypes.create_string_buffer(offset + ctypes.sizeof(ids_type))
            ok = query(job, PROCESS_ID_LIST, data, ctypes.sizeof(data), None)
            error = ctypes.get_last_error()
            if not ok and error != ERROR_MORE_DATA:
                raise ctypes.WinError(error)
            assigned, listed = counts_type.from_buffer(data)
            if ok and listed == assigned:
                return ids_type.from_buffer(data, offset)[:listed]
            capacity = max(capacity * 2, assigned)

    @contextmanager
    def job_process_handles(job):
        handles = []
        try:
            for pid in job_process_ids(job):
                handle = open_process(PROCESS_WAIT_AND_QUERY, False, pid)
                if not handle:
                    error = ctypes.get_last_error()
                    if error == ERROR_INVALID_PARAMETER:  # PID exited after enumeration.
                        continue
                    raise ctypes.WinError(error)
                member = win.BOOL()
                if not in_job(handle, job, ctypes.byref(member)):
                    error = ctypes.get_last_error()
                    close_handle(handle)
                    raise ctypes.WinError(error)
                if member.value:
                    handles.append(handle)
                else:
                    close_handle(handle)  # A reused PID is outside this job.
            yield handles
        finally:
            for handle in handles:
                close_handle(handle)

    def wait_job_empty(job, deadline):
        accounting = Accounting()
        while True:
            if not query(job, BASIC_ACCOUNTING, ctypes.byref(accounting), ctypes.sizeof(accounting), None):
                raise ctypes.WinError(ctypes.get_last_error())
            if accounting.active == 0:
                return True
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return False
            time.sleep(min(0.05, remaining))

    def stop_windows_job(job):
        deadline = time.monotonic() + STOP_TIMEOUT_SECONDS
        # Windows can clear a process from job accounting before its handle signals.
        with job_process_handles(job) as handles:
            if not terminate_job(job, 130):
                raise ctypes.WinError(ctypes.get_last_error())
            for handle in handles:
                remaining_ms = max(0, int((deadline - time.monotonic()) * 1000))
                result = wait_handle(handle, remaining_ms)
                if result == WAIT_TIMEOUT:
                    raise RuntimeError(UNCONFIRMED_EXIT)
                if result != WAIT_OBJECT_0:
                    raise ctypes.WinError(ctypes.get_last_error())
        if not wait_job_empty(job, deadline):
            raise RuntimeError(UNCONFIRMED_EXIT)


@contextmanager
def cli_process(command, *, cwd, env, prompt, stdout, stderr):
    if os.name != 'nt':
        with prompt.open('rb') as stdin:
            process = subprocess.Popen(command, cwd=cwd, env=env, stdin=stdin, stdout=stdout,
                                       stderr=stderr, start_new_session=True)
            def stop():
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            try:
                yield process, stop
            finally:
                stop()
                process.wait()
        return

    job = create_job(None, None)
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())
    process = None
    try:
        limits = ExtendedLimit()
        limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not set_info(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
            raise ctypes.WinError(ctypes.get_last_error())
        process = subprocess.Popen([sys.executable, '-c', GATE, str(prompt), *command], cwd=cwd, env=env,
                                   stdin=subprocess.PIPE, stdout=stdout, stderr=stderr,
                                   creationflags=subprocess.CREATE_NO_WINDOW)
        if not assign(job, int(process._handle)):
            raise ctypes.WinError(ctypes.get_last_error())
        process.stdin.write(b'1')
        process.stdin.close()

        def stop():
            stop_windows_job(job)

        yield process, stop
        if not wait_job_empty(job, time.monotonic() + EXIT_GRACE_SECONDS):
            stop()
    finally:
        close_handle(job)
        if process is not None:
            if not process.stdin.closed:
                process.stdin.close()
            process.wait(timeout=10)
