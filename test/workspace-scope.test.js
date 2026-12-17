'use strict'

const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')

const plugin = require('../src')
let dispose
let disposed = false

let rootA
let rootB
let server
let port

before(async () => {
  rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fs-a-'))
  rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fs-b-'))
  fs.writeFileSync(path.join(rootA, 'only-a.txt'), 'A')
  fs.writeFileSync(path.join(rootB, 'only-b.txt'), 'B')
  const roots = new Map([['a', rootA], ['b', rootB]])
  plugin.apply({
    sessions: { get: id => roots.has(id) ? { header: { cwd: roots.get(id) } } : undefined },
    effect: setup => { dispose = setup() },
    webServer: {
      register(route) {
        assert.equal(route.auth, 'required')
        assert.equal(route.kind, 'prefix')
        assert.equal(route.path, '/api/dsh-file-share')
        server = http.createServer(route.handler)
        return () => { disposed = true }
      },
    },
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = server.address().port
})

after(() => {
  dispose()
  assert.ok(disposed)
  try { server && server.close() } catch {}
  try { fs.rmSync(rootA, { recursive: true, force: true }) } catch {}
  try { fs.rmSync(rootB, { recursive: true, force: true }) } catch {}
})

const base = () => `http://127.0.0.1:${port}/api/dsh-file-share`

test('每个会话只看到自己的工作区：列表隔离 + 上传落到对应根', async () => {
  const la = await (await fetch(`${base()}/list?sessionId=a`)).json()
  assert.ok(la.entries.some((e) => e.name === 'only-a.txt'))
  assert.ok(!la.entries.some((e) => e.name === 'only-b.txt'))
  const lb = await (await fetch(`${base()}/list?sessionId=b`)).json()
  assert.ok(lb.entries.some((e) => e.name === 'only-b.txt'))
  assert.ok(!lb.entries.some((e) => e.name === 'only-a.txt'))

  const up = await fetch(`${base()}/upload?path=&name=up.txt&sessionId=a`, { method: 'POST', body: 'to A' })
  assert.equal(up.status, 201)
  assert.ok(fs.existsSync(path.join(rootA, 'up.txt')))
  assert.ok(!fs.existsSync(path.join(rootB, 'up.txt')))
})

test('越界仍被拒：../../ 逃不出会话工作区', async () => {
  const r = await fetch(`${base()}/download?path=..%2F..%2Fetc%2Fhosts&sessionId=a`)
  assert.equal(r.status, 400)
  const l = await fetch(`${base()}/list?path=..&sessionId=a`)
  assert.equal(l.status, 400)
})

test('无效 sessionId → 404 语义', async () => {
  const r = await fetch(`${base()}/list?sessionId=nope`)
  assert.equal(r.status, 404)
  const body = await r.json()
  assert.equal(body.ok, false)
})

test('宿主 API 不开放跨域访问，拒绝跨站写入', async () => {
  const r = await fetch(`${base()}/list?sessionId=a`)
  assert.equal(r.headers.get('access-control-allow-origin'), null)
  const status = await new Promise((resolve, reject) => {
    const request = http.request(`${base()}/mkdir?sessionId=a&path=bad`, {
      method: 'POST', headers: { 'sec-fetch-site': 'cross-site' },
    }, response => {
      response.resume()
      resolve(response.statusCode)
    })
    request.on('error', reject)
    request.end()
  })
  assert.equal(status, 403)
  assert.equal(fs.existsSync(path.join(rootA, 'bad')), false)
})
