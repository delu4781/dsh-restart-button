/**
 * dsh-restart-button — restart helper for the DeepSeek Harness desktop app (macOS).
 *
 * Started detached by the plugin's Host half with the spec as JSON in
 * `DSH_RESTART_SPEC`:
 *   mainPid            Electron main process (parent of the Host)
 *   hostPid            Host process (Electron in Node mode) that started this helper
 *   exe                Application executable to start again
 *   port               Web port the Host listens on (0 = do not wait for it)
 *   statusFile         File this helper writes its progress into (read by the Host)
 *   logFile            Append-only log file
 *   startDelayMs       Pause after "verified" so the HTTP answer reaches the window
 *   hostExitTimeoutSec How long the Host may take to tear down gracefully
 *   dryRun             Verify and report only; never stop or start anything
 *
 * Sequence (macOS analogue of restart-desktop.ps1):
 *   1. verify: mainPid runs exe, and hostPid is a child of mainPid
 *   2. write "verified", wait startDelayMs
 *   3. SIGSTOP the Electron main process so it cannot react to the Host leaving
 *      (no crash dialog, no automatic relaunch), write "ready suspended"
 *      (or "ready unsuspended" when the stop is impossible)
 *   4. the Host disconnects from the shell and tears down gracefully; wait for it
 *      (SIGKILL it after hostExitTimeoutSec)
 *   5. kill the frozen main process and every remaining process in its group
 *      (renderer, GPU, network, billion-context) so nothing holds the Web port
 *   6. wait for the Web port to be released, relaunch the app with `open -a`
 */
import { spawn, execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { dirname } from 'node:path'

const spec = JSON.parse(process.env.DSH_RESTART_SPEC ?? '{}')
delete process.env.DSH_RESTART_SPEC
delete process.env.DSH_RESTART_SCRIPT
delete process.env.ELECTRON_RUN_AS_NODE

function stamp() {
  const d = new Date()
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
}

function log(message) {
  try {
    mkdirSync(dirname(spec.logFile), { recursive: true })
    appendFileSync(spec.logFile, `[${stamp()}] [mac-helper ${process.pid}] ${message}\n`)
  } catch {}
}

function setStatus(value) {
  try {
    const tmp = `${spec.statusFile}.${process.pid}.tmp`
    writeFileSync(tmp, value)
    renameSync(tmp, spec.statusFile)
  } catch (error) {
    log(`could not write status "${value}": ${String(error)}`)
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function psCommand(pid) {
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

function psPPid(pid) {
  try {
    return Number(execFileSync('ps', ['-p', String(pid), '-o', 'ppid='], { encoding: 'utf8' }).trim())
  } catch {
    return NaN
  }
}

function psPgid(pid) {
  try {
    return Number(execFileSync('ps', ['-p', String(pid), '-o', 'pgid='], { encoding: 'utf8' }).trim())
  } catch {
    return NaN
  }
}

/** Descendant pids of `pid` (children, grandchildren, …), excluding `pid` itself. */
function descendants(pid) {
  let out = []
  try {
    const table = execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' })
    const parentOf = new Map()
    for (const line of table.split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(\d+)$/)
      if (m) parentOf.set(Number(m[1]), Number(m[2]))
    }
    const kids = (p) => [...parentOf.entries()].filter(([, pp]) => pp === p).map(([c]) => c)
    const queue = kids(pid)
    const seen = new Set()
    while (queue.length) {
      const c = queue.shift()
      if (seen.has(c)) continue
      seen.add(c)
      out.push(c)
      for (const k of kids(c)) queue.push(k)
    }
  } catch {}
  return out
}

async function waitGone(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!alive(pid)) return true
    await sleep(100)
  }
  return !alive(pid)
}

function listening(port) {
  return new Promise((resolve) => {
    const socket = connect({ port, host: '127.0.0.1' })
    const done = (value) => {
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(3000, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

function kill(pid, sig = 'SIGKILL') {
  try {
    process.kill(pid, sig)
    return true
  } catch {
    return false
  }
}

async function main() {
  const mainPid = Number(spec.mainPid)
  const hostPid = Number(spec.hostPid)
  const exe = String(spec.exe)
  const port = Number(spec.port)
  const startDelayMs = Number.isFinite(spec.startDelayMs) ? Number(spec.startDelayMs) : 700
  const hostExitTimeoutSec = Number.isFinite(spec.hostExitTimeoutSec) ? Number(spec.hostExitTimeoutSec) : 15
  const dryRun = spec.dryRun === true

  if (!Number.isSafeInteger(mainPid) || !Number.isSafeInteger(hostPid) || typeof exe !== 'string' || exe === '') {
    throw new Error('invalid restart spec')
  }

  // ---- 1. verify
  try {
    log(`start: main=${mainPid} host=${hostPid} exe="${exe}" port=${port} dryRun=${dryRun}`)
    const mainCmd = psCommand(mainPid)
    if (mainCmd === '') throw new Error(`main process ${mainPid} is not running`)
    if (!mainCmd.includes(exe) && !mainCmd.includes('DeepSeek Harness')) {
      throw new Error(`process ${mainPid} runs "${mainCmd}", not "${exe}"`)
    }
    if (psCommand(hostPid) === '') throw new Error(`host process ${hostPid} is not running`)
    const hostPPid = psPPid(hostPid)
    if (hostPPid !== mainPid) throw new Error(`host ${hostPid} has parent ${hostPPid}, not ${mainPid}`)
    log(`verified: main cmd [${mainCmd}], host parent ${hostPPid}`)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    log(`abort before any change: ${reason}`)
    setStatus(`failed: ${reason}`)
    process.exitCode = 2
    return
  }

  if (dryRun) {
    log('dry run: verification passed; nothing was stopped or started')
    setStatus(`dryrun ok main=${mainPid} host=${hostPid}`)
    return
  }

  setStatus('verified')

  // ---- 2. freeze the shell before the Host leaves
  await sleep(startDelayMs)
  const stopped = kill(mainPid, 'SIGSTOP')
  log(`SIGSTOP(${mainPid}) -> ${stopped}`)
  setStatus(stopped ? 'ready suspended' : 'ready unsuspended')

  // ---- 3. graceful Host teardown (it disconnects as soon as it reads "ready")
  if (await waitGone(hostPid, hostExitTimeoutSec * 1000)) {
    log('host exited')
  } else {
    log(`host still running after ${hostExitTimeoutSec}s; terminating it`)
    kill(hostPid, 'SIGKILL')
    await waitGone(hostPid, 5000)
  }

  // ---- 4. end the whole application process group
  const pgid = psPgid(mainPid)
  const group = Number.isSafeInteger(pgid) && pgid > 0 ? pgid : mainPid
  const children = descendants(mainPid)
  log(`killing group ${group} (children: ${children.join(', ') || 'none'})`)
  kill(mainPid, 'SIGCONT') // unfreeze so it dies under SIGKILL without a stopped state lingering
  kill(-group, 'SIGKILL') // negative pid = process group
  await waitGone(mainPid, 10000)
  if (alive(mainPid)) {
    log('main still alive after group kill; killing directly')
    kill(mainPid, 'SIGKILL')
    await waitGone(mainPid, 5000)
  }
  for (const child of children) {
    if (alive(child)) {
      log(`terminating leftover child ${child}`)
      kill(child, 'SIGKILL')
    }
  }

  // ---- 5. wait for the Web port, then relaunch
  if (Number.isSafeInteger(port) && port > 0) {
    const deadline = Date.now() + 20000
    while (Date.now() < deadline && (await listening(port))) await sleep(250)
    log(`port ${port} ${(await listening(port)) ? 'is still in use; starting anyway' : 'is free'}`)
  }

  // `open -a` goes through LaunchServices and starts the app bundle correctly.
  try {
    const child = spawn('open', ['-a', 'DeepSeek Harness'], { detached: true, stdio: 'ignore' })
    child.once('error', (error) => log(`open -a failed: ${String(error)}; falling back to exe`))
    child.unref()
    log('relaunched via open -a "DeepSeek Harness"')
  } catch (error) {
    log(`open -a threw: ${String(error)}; starting exe directly`)
    try {
      const child = spawn(exe, [], { detached: true, stdio: 'ignore' })
      child.unref()
      log(`relaunched "${exe}" as pid ${child.pid}`)
    } catch (e2) {
      log(`relaunch failed: ${String(e2)}`)
    }
  }

  await sleep(500)
  rmSync(spec.statusFile, { force: true })
  log('restart complete')
}

main().catch((error) => {
  log(`restart failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  setStatus(`failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
