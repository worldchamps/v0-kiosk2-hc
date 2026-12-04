const test = require("node:test")
const assert = require("node:assert/strict")
const { cliToken } = require("../ops/updates/admin.cjs")

test("gcloud token runs without stdin and with a timeout", () => {
  const calls = []
  const token = cliToken("google", (command, options) => { calls.push({ command, options }); return { status: 0, stdout: "tok\n" } })
  assert.equal(token, "tok")
  assert.match(calls[0].command, /gcloud\.cmd" auth print-access-token --quiet$/)
  assert.equal(calls[0].options.timeout, 30000)
  assert.equal(calls[0].options.stdio[0], "ignore")
})

test("gcloud timeout kills the orphaned children of cmd.exe and fails without a token", () => {
  const calls = []
  const run = (command, args, options) => {
    calls.push({ command, args, options })
    return calls.length === 1 ? { pid: 4321, signal: "SIGTERM", error: Object.assign(new Error("spawnSync ETIMEDOUT"), { code: "ETIMEDOUT" }) } : { status: 0 }
  }
  assert.throws(() => cliToken("google", run), /did not answer in 30s/)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].command, "powershell.exe")
  const script = calls[1].args.at(-1)
  // Only our gcloud python: reused PIDs must not take down unrelated process trees.
  assert.match(script, /ParentProcessId=4321 AND Name='python\.exe'/)
  assert.match(script, /CommandLine -match 'gcloud\\\.py' -and \$_\.CreationDate -ge \$since/)
  assert.match(script, /Stop-Process -Id \$_\.ProcessId -Force/)
  assert.doesNotMatch(script, /taskkill|\/T/)
})

test("a CLI that cannot start is not reported as a timeout and triggers no cleanup", () => {
  const calls = []
  const run = (command, args, options) => { calls.push(command); return { error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }) } }
  assert.throws(() => cliToken("google", run), /google CLI could not start/)
  assert.equal(calls.length, 1)
})

test("github CLI timeout fails without a cleanup shell", () => {
  const calls = []
  const run = (command, args, options) => { calls.push({ command, args, options }); return { pid: 7, signal: "SIGTERM", error: Object.assign(new Error("spawnSync ETIMEDOUT"), { code: "ETIMEDOUT" }) } }
  assert.throws(() => cliToken("github", run), /github CLI did not answer/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.timeout, 30000)
})
