# Review of M2-A (Windows Job Object and the `ta-helper` skeleton), branch `feature/v2-m2`

Commits 21ed1d3 and cccb695, on top of `feature/v2-p0`. Reviewer: advisor, the author of `v2-complete.md`.
Date: 12 Dec 2026. This review is read-only: this file is my only change. The working checkout is on another branch
(`feature/v2-m1a`), so I tested an export of `feature/v2-m2` (`git archive` into `/tmp/m2rev`, with `node_modules`
copied) without touching git state.

## What I ran (on the export of `feature/v2-m2`)

| Check | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `npx vitest run` | **40 files: 779 passed, 2 skipped** |
| `cargo test --workspace` (agents/) | `ta-helper` 19 passed, `tassist_agent_core` 1 passed |
| `cargo check --target x86_64-pc-windows-gnu -p ta-helper` | Finished (windows-sys 0.59) |

## Verdict

**Ready after fixes: one High (H1).**

The design is right:
- a Job Object with `KILL_ON_JOB_CLOSE` and no breakaway;
- the child created suspended, assigned to the job, then resumed;
- the job closed when the command ends, so `start /b` orphans die with it;
- fail closed: no self-check means no `shell`, with `helper_unavailable`, and `shell` is removed from consent prompts
  and from `effective`;
- the helper is found only at an absolute path from the config file;
- the desk frame protocol has lengths bounded before any allocation, and strict, hand-written validation of every
  helper message, with kill and capped restarts;
- CI builds and tests the crate on Linux and cross-checks the Windows target.

**However**, the way the agent starts the helper for a real command almost certainly fails on the **default install
path**, which contains a space. That is invisible to the fake-spawn tests.

## Findings

### High

**H1. With `windowsVerbatimArguments`, Node does not quote the program path, so `ta-helper job` cannot parse its own
command line when installed under `C:\Program Files\…`**
- **Where:**
  - `agents/node-agent/src/ops/shell.ts` (Windows branch: `file = helperPath`, `verbatim = true`, `spawnFn(file, args,
    {windowsVerbatimArguments: verbatim})`);
  - `agents/helper/src/main.rs` (`std::env::args_os()` picks the subcommand);
  - `agents/helper/src/cmdline.rs:71` (`take_token` reads the program token).
- **Cause:** Node puts `options.argv0 || file` in front of the arguments. In verbatim mode libuv
  (`make_program_args`) copies **every** argument unquoted, **including argv[0]**. For the design's install path (D11:
  `%ProgramFiles%\T-Assistance Agent\ta-helper.exe`), the helper's raw command line becomes
  `C:\Program Files\T-Assistance Agent\ta-helper.exe job -- C:\Windows\System32\cmd.exe /d /s /c "…"`.
  `args_os()` then sees `Files\T-Assistance` as the subcommand, and `main` prints usage and exits 2.
- **Why the tests pass:** the self-check spawns **without** `windowsVerbatimArguments`, so libuv quotes argv[0] and the
  self-check passes. The agent therefore reports `cmd` and `powershell` as available, and **every command then exits
  with code 2**. `shell-win.test.ts` uses `C:\Program Files\…` but a fake `spawn`, so it never builds the real command
  line.
- **Impact:** commands are unusable on every standard Windows install. It fails closed (nothing runs outside a job), so
  this is not a security hole, but it defeats M2's purpose. I could not run Windows here: confirm on hardware first
  (test W1 below). Fix it regardless, because the fix is harmless if Node behaves otherwise.
- **Required fix:**
  - pass `argv0: quoteWindowsArg(helperPath)` in the Windows spawn options (Node uses `argv0` as args[0], and libuv
    copies it verbatim, so the quotes survive);
  - or avoid verbatim mode altogether and have the helper read the shell's arguments in a form that needs no CRT
    round trip (for example, base64 of the exact tail after `--`).
  - Add a unit test that rebuilds the exact Windows command line the way libuv does (verbatim: join with spaces; else
    CRT-quote) from the recorded `spawn` call, then feeds it to the Rust parser's rules (a JS port of `parse_job`, or
    golden strings shared with `cmdline.rs` tests). Assert `job` / `--` / `cmd.exe` and the tail are recovered, for a
    helper path with spaces.
  - Add a matching `cmdline.rs` test with a quoted program path containing spaces (it exists for the quoted form; keep
    it).
  - Add W1 to the hardware list.

### Low

| # | Where | Problem | Fix |
| --- | --- | --- | --- |
| L1 | `agents/helper/src/job_win.rs:108-129` | If the helper dies (killed by cancel or revoke) in the gap between `CreateProcessW(CREATE_SUSPENDED)` and `AssignProcessToJobObject`, the child stays **suspended forever** outside any job. It never runs, but it leaks a process. | Create the child already in the job with `PROC_THREAD_ATTRIBUTE_JOB_LIST` (`STARTUPINFOEXW`, Windows 10+). Keep the current path only as a fallback that still fails closed. |
| L2 | `job_win.rs:113` (`bInheritHandles = 1`) | Every inheritable handle of the helper goes to the command, not only the three std handles. Today libuv makes only stdio inheritable, so it is safe now, but it depends on that. | Use `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` with exactly the three std handles (it combines with L1's attribute list). |
| L3 | `job_win.rs:160-164`; `shell.ts` exit handling | A helper failure (CreateProcess or job errors) exits with code 1, the same as an ordinary failing command. The technician sees "exit 1" plus a stderr line, not `helper_unavailable`, and the audit records a normal finish. | Exit with a reserved code (for example 0x7A55, documented) on helper-side failures. The agent maps it to `shell.exit` with `errorCode: "helper_unavailable"` and logs it locally. |
| L4 | `agents/node-agent/src/helper.ts` `parseHelperMessage` (`capture.started` spreads unvalidated fields; `displays` items are unchecked objects) | It is harmless in M2 (the desk skeleton answers `unsupported`), but M1 will consume these fields. | In M1-A: validate width, height, codec and display (and every display item: id ≤ 63, name ≤ 200, size 1..8192, primary boolean) and copy only the known fields. |

### Accepted deviations

| Deviation | Decision |
| --- | --- |
| `windows-sys` instead of the `windows` crate | **Accept.** Same Microsoft bindings, smaller, no COM wrappers needed for jobs. M1 (DXGI, Media Foundation) may add `windows` for COM; that is fine. |
| Frame `length` counts the kind byte plus the payload | **Accept.** It is unambiguous and both sides agree and test it. I will state it in design 3.6 at the next design edit. |
| cmd keeps the outer quotes (`/d /s /c "chcp 65001>nul & …"`) | **Accept.** This is v1's exact cmd behaviour; with `/s`, cmd strips exactly the outer pair. |
| New config key `helperPath` (absolute; default next to `agent.config.json`; never from PATH or the environment) | **Accept.** It is in the strict config file that IT installs and users cannot write (v1 4.7). |
| Consent text names Task Scheduler, WMI, services and `runas` as escapes | **Accept.** It matches D3. |

## Checked and found sound

- **Job:**
  - only `KILL_ON_JOB_CLOSE`, no `BREAKAWAY_OK` or `SILENT_BREAKAWAY_OK`;
  - resume only after a successful assignment; every failure terminates the child and exits non-zero;
  - the job is dropped when the command returns, so background children die with it (Windows parity with posix
    `reapTree`);
  - `std::process::exit` happens after `run_in_job` returns, so the job handle is already closed.
- **Self-check:** `job --selftest` creates and closes a job, and must print exactly `ok job`. It has a timeout. Until it
  passes, `shellUsable` is false (also when the check has not run, and when no path is configured), and `availableShells`
  returns `[]`.
- **Kill path:** cancel, revoke and end kill the helper (TerminateProcess), which closes the job; `taskkill /T` follows
  as a second step.
- **Frame protocol (Rust and TS):**
  - lengths 0 and above `1 + header + 4 MiB` are refused before buffering;
  - JSON ≤ 64 KiB; unknown kinds are refused;
  - truncated input is an error, not a hang;
  - a protocol version mismatch at hello is refused;
  - `desk` answers screen requests with `unsupported` and exits when stdin closes.
- **The helper as untrusted output:** a malformed frame or message kills the helper, restarts are capped
  (`helperRestartsPerSession`), and `onGiveUp` is the hook for M1's `screen.stopped {reason: "helper"}`.
- **Posix behaviour** is unchanged (the existing shell tests pass).

## Windows hardware test list (run before any Windows rollout; record results in `docs/design/v2-hw-results.md`)

Use Windows 10 22H2 and Windows 11 24H2, the agent installed under `C:\Program Files\T-Assistance Agent\`, and a
standard (non-admin) user.

| # | Test | Expected |
| --- | --- | --- |
| W1 | Agent start → `ta-helper job --selftest`; then `echo hi` in cmd and `Get-Date` in PowerShell (**H1**) | Self-check `ok job`; both commands run, exit 0, output intact |
| W2 | `start /b ping -t 127.0.0.1`, then the command returns | No `ping.exe` remains after the command ends (Task Manager / `tasklist`) |
| W3 | `ping -t 127.0.0.1` running → Cancel; → revoke `shell`; → End session; → kill the agent process; → unplug the network for 30 s | In every case the whole tree is gone within 1 s (5 s for signal loss: 30 s) |
| W4 | `cmd /c start "" notepad` | Notepad closes when the command ends (it is in the job). Document that GUI programs started from the shell close with it |
| W5 | Exit codes: `exit /b 7`, PowerShell `exit 3`, a missing program | 7, 3, and 9009 / non-zero, reported exactly |
| W6 | UTF-8: `echo ทดสอบ ລາວ`, PowerShell `Write-Output "ทดสอบ"` | Text intact on the console |
| W7 | Escape check: `schtasks /create … /sc once`, `wmic process call create notepad`, `runas` | These outlive the job, as the consent text says; each command is in the audit |
| W8 | Delete `ta-helper.exe`, then start the agent | Self-check fails, a warning shows, `shell` is not offered, and `shell.exec` answers `helper_unavailable` |
| W9 | `taskkill /F /IM ta-helper.exe` during `ping -t` | `ping` dies at once (kill on job close) |
| W10 | The agent itself running inside a job (for example launched from a CI runner, or an app that uses jobs) | Nested jobs work (Windows 8+); W2 and W3 still hold |
| W11 | Defender / SmartScreen on the unsigned `ta-helper.exe` | No block on a GPO-deployed install; record any warning |
| W12 | A path with spaces and non-ASCII characters in the user's home (cwd) | Commands run with that cwd |

---

## Verification of fixes (commits cedd975, 4e4cbed, 7af6f37), worktree `/home/claude/ta-m2`

Reviewer: advisor, 12 Dec 2026. Read-only: this section is my only change, and the file is left uncommitted (it was not
in this worktree yet, so I copied my earlier review here first). Every claim below was checked in `git diff cccb695..7af6f37`.

### Tests observed (in the worktree)

| Check | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `npx vitest run` | **40 files: 781 passed, 2 skipped** |
| `cargo test --workspace` | `ta-helper` 19 passed, core 1 passed |
| `cargo check --target x86_64-pc-windows-gnu -p ta-helper` | Finished |

### Findings

| # | Status | Evidence |
| --- | --- | --- |
| H1 | **Fixed** (still to be confirmed on hardware, W1) | The Windows spawn passes `argv0: quoteWindowsArg(file)` together with `windowsVerbatimArguments: true`, so libuv copies a quoted program path. `shell-win.test.ts` rebuilds the command line the way libuv does in verbatim mode for a helper under `C:\Program Files\…`, and checks that `job`, `--`, the shell and the tail are recovered. The self-check spawn stays non-verbatim, so libuv already quotes it. |
| L1 | **Fixed** | The child is created **inside** the job with `PROC_THREAD_ATTRIBUTE_JOB_LIST` (no window in which it runs or sits suspended outside the job). Where that fails, the code falls back to create suspended, assign, then resume, and terminates the child and fails if either step fails. Fail closed. |
| L2 | **Fixed** | `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` lists only the three std handles, de-duplicated (duplicates would make CreateProcess fail). The attribute list is freed on drop. |
| L3 | **Fixed** | Every helper-side failure (self-check, job or process creation, a bad command line) exits with `0x7A55`. The agent maps that code to `outcome: "failed"` with `errorCode: "helper_unavailable"` in `op_result` and in the local log, and adds a stderr line for the technician. |

### Notes (Info; none block)

- A command can still exit with 31317 on purpose (`exit /b 31317`). It is then reported as a helper failure. That is
  harmless, because the audit already holds the command text, and it is acceptable.
- If all three std handles were invalid, the handle list would be empty and `bInheritHandles = 1` would fall back to
  inheriting every inheritable handle. It cannot happen with the agent's spawn (`ignore` gives a valid NUL handle, and
  stdout and stderr are pipes). If cheap, pass `bInheritHandles = 0` when the list is empty.
- Errors in `main.rs`'s own subcommand dispatch (before `job_win`) still exit with 2, not `0x7A55`. With H1 fixed this
  path is unreachable from the agent.

### Verdict

**Ready to merge.** The Windows rollout stays gated on the hardware list W1–W12. W1 (the default install path under
`C:\Program Files\T-Assistance Agent\`) confirms H1 on a real machine.
