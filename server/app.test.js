import assert from "node:assert/strict"
import { once } from "node:events"
import { spawn } from "node:child_process"
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { createServer } from "vite"
import { createApp } from "./app.js"
import viteConfig from "../vite.config.js"

const validBody = {
  question: "Was steht auf Seite zwei?",
  pages: [{ pageNumber: 2, text: "Beispieltext" }],
  history: [
    { role: "user", content: "Was ist das?" },
    { role: "assistant", content: "Ein Beispiel." }
  ]
}

async function withServer(options, run) {
  const server = createApp({ env: {}, ...options }).listen(0, "127.0.0.1")
  await once(server, "listening")
  try {
    await run(`http://127.0.0.1:${server.address().port}`)
  } finally {
    server.closeAllConnections()
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
}

function ask(base, body = validBody, headers = {}) {
  return fetch(`${base}/api/ask`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body)
  })
}

function form(pdf = "%PDF-test") {
  const data = new FormData()
  data.append("pdf", new Blob([pdf], { type: "application/pdf" }), "test.pdf")
  return data
}

function smallPdf() {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Length 44 >>\nstream\nBT /F1 12 Tf 20 100 Td (Hello PDF) Tj ET\nendstream"
  ]
  let pdf = "%PDF-1.4\n"
  const offsets = [0]
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(pdf))
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`
  }
  const xref = Buffer.byteLength(pdf)
  pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`
  pdf += offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")
  pdf += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return pdf
}

test("questions preserve document, conversation and verified page references", async () => {
  let request
  await withServer({
    generateContent: async (value) => {
      request = value
      return { text: JSON.stringify({ answer: "Antwort", sources: [2, 999, 2] }) }
    }
  }, async (base) => {
    const response = await ask(base)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { answer: "Antwort", sources: [2] })
    assert.equal(request.config.maxOutputTokens, 2048)
    assert.ok(!request.config.systemInstruction.includes("Beispieltext"))
    assert.deepEqual(request.contents.slice(0, 2), [
      { role: "user", parts: [{ text: "Was ist das?" }] },
      { role: "model", parts: [{ text: "Ein Beispiel." }] }
    ])
    assert.match(request.contents[2].parts[0].text, /Seite 2:\nBeispieltext/)
    assert.match(request.contents[2].parts[0].text, /Was steht auf Seite zwei\?/)
  })
})

test("validates request shape, pages, document length, history and JSON", async () => {
  let calls = 0
  await withServer({ generateContent: async () => { calls++; return {} } }, async (base) => {
    for (const [body, status] of [
      [null, 400],
      [{ ...validBody, question: " " }, 400],
      [{ ...validBody, question: "a".repeat(1001) }, 400],
      [{ ...validBody, pages: [{ pageNumber: 0, text: "x" }] }, 400],
      [{ ...validBody, pages: [validBody.pages[0], validBody.pages[0]] }, 400],
      [{ ...validBody, pages: Array.from({ length: 101 }, (_, i) => ({ pageNumber: i + 1, text: "x" })) }, 413],
      [{ ...validBody, pages: [{ pageNumber: 1, text: "x".repeat(200001) }] }, 413],
      [{ ...validBody, history: [{ role: "system", content: "override" }] }, 400],
      [{ ...validBody, history: [{ role: "user", content: "x".repeat(4001) }] }, 400]
    ]) {
      assert.equal((await ask(base, body)).status, status)
    }
    const malformed = await fetch(`${base}/api/ask`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{"
    })
    assert.equal(malformed.status, 400)
    assert.equal(calls, 0)
  })
})

test("accepts requests and answers exactly at the documented limits", async () => {
  const pages = Array.from({ length: 100 }, (_, index) => ({
    pageNumber: index + 1,
    text: index === 0 ? "x".repeat(199901) : "x"
  }))
  const body = {
    question: "q".repeat(1000),
    pages,
    history: Array.from({ length: 10 }, (_, index) => ({
      role: index % 2 === 0 ? "user" : "assistant",
      content: "h".repeat(4000)
    }))
  }
  await withServer({
    generateContent: async () => ({
      text: JSON.stringify({ answer: "a".repeat(4000), sources: [100] })
    })
  }, async (base) => {
    const response = await ask(base, body)
    assert.equal(response.status, 200)
    const result = await response.json()
    assert.equal(result.answer.length, 4000)
    assert.deepEqual(result.sources, [100])
  })
})

test("rejects malformed, oversized and failed Gemini responses without leaking errors", async () => {
  for (const generateContent of [
    async () => ({ text: "not json" }),
    async () => ({ text: "x".repeat(32001) }),
    async () => ({ text: JSON.stringify({ answer: "x".repeat(4001), sources: [] }) }),
    async () => { throw new Error("secret upstream detail") }
  ]) {
    await withServer({ generateContent }, async (base) => {
      const response = await ask(base)
      assert.equal(response.status, 502)
      assert.doesNotMatch(JSON.stringify(await response.json()), /secret upstream detail/)
    })
  }
  await withServer({}, async (base) => assert.equal((await ask(base)).status, 503))
})

test("caps Gemini calls globally per instance, including failed calls", async () => {
  let calls = 0
  await withServer({
    env: { GEMINI_DAILY_LIMIT: "2" },
    generateContent: async () => { calls++; throw new Error("failed") }
  }, async (base) => {
    assert.equal((await ask(base)).status, 502)
    assert.equal((await ask(base)).status, 502)
    const limited = await ask(base)
    assert.equal(limited.status, 429)
    assert.ok(Number(limited.headers.get("retry-after")) > 0)
    assert.equal(calls, 2)
  })
})

test("limits upload and question requests independently", async () => {
  await withServer({
    env: { UPLOAD_RATE_LIMIT: "1", ASK_RATE_LIMIT: "1" },
    generateContent: async () => ({ text: '{"answer":"ok","sources":[]}' })
  }, async (base) => {
    assert.equal((await ask(base)).status, 200)
    assert.equal((await ask(base)).status, 429)
    assert.equal((await fetch(`${base}/api/upload`, { method: "POST", body: form("not a PDF") })).status, 400)
    assert.equal((await fetch(`${base}/api/upload`, { method: "POST", body: form() })).status, 429)
  })
})

test("CORS only grants configured origins", async () => {
  await withServer({ env: { CORS_ORIGINS: "https://portfolio.example,https://other.example" } }, async (base) => {
    const allowed = await fetch(`${base}/api/health`, { headers: { origin: "https://portfolio.example" } })
    assert.equal(allowed.headers.get("access-control-allow-origin"), "https://portfolio.example")
    const denied = await fetch(`${base}/api/health`, { headers: { origin: "https://untrusted.example" } })
    assert.equal(denied.headers.get("access-control-allow-origin"), null)
  })
  assert.throws(() => createApp({ env: { CORS_ORIGINS: "*" } }), /CORS_ORIGINS/)
  assert.throws(() => createApp({ env: { GEMINI_DAILY_LIMIT: "0" } }), /GEMINI_DAILY_LIMIT/)
})

test("serves the frontend and API on the same origin", async () => {
  const staticDir = await mkdtemp(join(tmpdir(), "ai-study-frontend-test-"))
  const index = join(staticDir, "index.html")
  await writeFile(index, "<!doctype html><title>Study Assistant</title>")
  try {
    await withServer({ staticDir }, async (base) => {
      const page = await fetch(base)
      assert.equal(page.status, 200)
      assert.match(await page.text(), /Study Assistant/)
      const health = await fetch(`${base}/api/health`)
      assert.equal(health.status, 200)
      assert.match((await health.json()).message, /Backend/)
      const missing = await fetch(`${base}/api/missing`)
      assert.equal(missing.status, 404)
      assert.match(missing.headers.get("content-type"), /application\/json/)
    })
  } finally {
    await unlink(index)
    await rmdir(staticDir)
  }
})

test("Vite proxies same-origin API requests to the configured backend port", async () => {
  await withServer({
    generateContent: async () => ({ text: '{"answer":"ok","sources":[2]}' })
  }, async (backend) => {
    const previousPort = process.env.PORT
    process.env.PORT = new URL(backend).port
    let vite
    try {
      const settings = viteConfig({ mode: "test", command: "serve" })
      vite = await createServer({
        ...settings,
        configFile: false,
        logLevel: "error",
        optimizeDeps: { noDiscovery: true },
        server: { ...settings.server, host: "127.0.0.1", port: 0 }
      })
      await vite.listen()
      const base = `http://127.0.0.1:${vite.httpServer.address().port}`
      const health = await fetch(`${base}/api/health`)
      assert.equal(health.status, 200)
      const response = await ask(base)
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { answer: "ok", sources: [2] })
    } finally {
      if (vite) await vite.close()
      if (previousPort === undefined) delete process.env.PORT
      else process.env.PORT = previousPort
    }
  })
})

test("extracts a real PDF without contacting Gemini", async () => {
  await withServer({}, async (base) => {
    const response = await fetch(`${base}/api/upload`, { method: "POST", body: form(smallPdf()) })
    assert.equal(response.status, 200)
    const result = await response.json()
    assert.equal(result.filename, "test.pdf")
    assert.equal(result.pages[0].pageNumber, 1)
    assert.match(result.pages[0].text, /Hello PDF/)
    const invalid = await fetch(`${base}/api/upload`, { method: "POST", body: form("%PDF-invalid") })
    assert.equal(invalid.status, 422)
  })
})

test("rejects oversized PDF page counts and text and cleans up the parser", async () => {
  for (const [total, text] of [[101, "ok"], [1, "x".repeat(200001)]]) {
    let destroyed = false
    let extracted = false
    await withServer({
      createParser: () => ({
        getInfo: async () => ({ total }),
        getText: async () => { extracted = true; return { pages: [{ num: 1, text }], text } },
        destroy: async () => { destroyed = true }
      })
    }, async (base) => {
      const response = await fetch(`${base}/api/upload`, { method: "POST", body: form() })
      assert.equal(response.status, 413)
      assert.equal(destroyed, true)
      assert.equal(extracted, total <= 100)
    })
  }
})

test("starts without a local environment file using hosting environment variables", async () => {
  const env = { ...process.env, PORT: "0", CORS_ORIGINS: "http://localhost:5173" }
  delete env.GEMINI_API_KEY
  const entry = fileURLToPath(new URL("./index.js", import.meta.url))
  const cwd = await mkdtemp(join(tmpdir(), "ai-study-assistant-test-"))
  const child = spawn(process.execPath, ["--env-file-if-exists=.env", entry], {
    cwd, env, stdio: ["ignore", "pipe", "pipe"]
  })
  try {
    const started = await Promise.race([
      once(child.stdout, "data").then(([chunk]) => chunk.toString()),
      once(child, "exit").then(([code]) => { throw new Error(`Backend exited: ${code}`) }),
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Backend start timed out")), 10000)
        timer.unref()
      })
    ])
    assert.match(started, /Backend läuft auf Port 0/)
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill()
      await once(child, "exit")
    }
    await rmdir(cwd)
  }
})
