// Runs a script on a test page inside the real macOS WKWebView (see
// test-webview-eval.m) and returns what it resolves to. Browser tests use it to
// check behaviour that Chrome may not share with the WebKit Argus runs on.
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const hasSystemWebView = process.platform === 'darwin'

/**
 * @param {string} url        page to load (the test's own Vite server)
 * @param {string} ready      expression that is truthy once the page is set up
 * @param {string} body       async function body; its return value is the result
 * @param {{ snapshot?: string }} [options] PNG path for a screenshot afterwards
 */
export async function runInSystemWebView(url, ready, body, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'argus-webview-eval-'))
  try {
    const binary = join(directory, 'webview-eval')
    const build = spawnSync('xcrun', ['clang', '-fobjc-arc', '-Wall', '-Werror', '-mmacosx-version-min=11.0',
      '-framework', 'AppKit', '-framework', 'WebKit',
      new URL('./test-webview-eval.m', import.meta.url).pathname, '-o', binary], { encoding: 'utf8' })
    if (build.status !== 0) throw new Error(build.stderr)
    // Asynchronous, so the test's Vite server keeps serving the WebView.
    const { code, stdout, stderr } = await new Promise((resolve, reject) => {
      const args = [url, ready, body, ...(options.snapshot ? [options.snapshot] : [])]
      const child = spawn(binary, args)
      let out = '', err = ''
      child.stdout.on('data', data => { out += data })
      child.stderr.on('data', data => { err += data })
      const timer = setTimeout(() => { child.kill(); reject(new Error(`WKWebView run timed out: ${err}`)) }, 60_000)
      child.on('error', reject)
      child.on('exit', exitCode => { clearTimeout(timer); resolve({ code: exitCode, stdout: out, stderr: err }) })
    })
    if (code !== 0) throw new Error(`WKWebView run failed (${code}): ${stderr}`)
    const result = JSON.parse(stdout)
    if (result && typeof result === 'object' && 'error' in result) throw new Error(`In WKWebView: ${result.error}`)
    return result
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
