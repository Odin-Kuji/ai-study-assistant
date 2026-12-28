import express from "express"
import cors from "cors"
import { rateLimit } from "express-rate-limit"
import multer from "multer"
import { PDFParse } from "pdf-parse"
import { fileURLToPath } from "node:url"

const MAX_PDF_SIZE = 10 * 1024 * 1024
const MAX_PAGES = 100
const MAX_DOCUMENT_LENGTH = 200000
const MAX_QUESTION_LENGTH = 1000
const MAX_HISTORY_MESSAGES = 10
const MAX_HISTORY_MESSAGE_LENGTH = 4000
const MAX_AI_RESPONSE_LENGTH = 32000
const MAX_ANSWER_LENGTH = 4000
const GEMINI_MODEL = "gemini-3.1-flash-lite"
const DAY_MS = 24 * 60 * 60 * 1000

function integerSetting(env, name, fallback, minimum = 1) {
  const raw = env[name]
  if (raw === undefined || raw === "") return fallback
  if (!/^\d+$/.test(raw)) throw new Error(`${name} muss eine ganze Zahl sein.`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`${name} muss mindestens ${minimum} sein.`)
  }
  return value
}

function allowedOrigins(env) {
  const origins = (env.CORS_ORIGINS || "http://localhost:5173")
    .split(",").map((origin) => origin.trim())
  for (const origin of origins) {
    let url
    try {
      url = new URL(origin)
    } catch {
      throw new Error("CORS_ORIGINS enthält eine ungültige Origin.")
    }
    if (!["http:", "https:"].includes(url.protocol) || url.origin !== origin) {
      throw new Error("CORS_ORIGINS muss vollständige Origins ohne Pfad enthalten.")
    }
  }
  return origins
}

function httpError(status, message) {
  const error = new Error(message)
  error.status = status
  error.expose = true
  return error
}

function buildContents(history, question) {
  const messages = history.map((message) => ({
    role: message.role === "assistant" ? "model" : "user",
    text: message.content
  }))
  messages.push({ role: "user", text: question })

  const contents = []
  for (const message of messages) {
    const last = contents[contents.length - 1]
    if (last && last.role === message.role) {
      last.parts[0].text += `\n${message.text}`
    } else if (last || message.role === "user") {
      contents.push({ role: message.role, parts: [{ text: message.text }] })
    }
  }
  return contents
}

function validateQuestion(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError(400, "Ungültige Anfrage.")
  }
  const question = typeof body.question === "string" ? body.question.trim() : ""
  if (!question) throw httpError(400, "Bitte gib eine Frage ein.")
  if (question.length > MAX_QUESTION_LENGTH) {
    throw httpError(400, `Die Frage ist zu lang (maximal ${MAX_QUESTION_LENGTH} Zeichen).`)
  }
  if (!Array.isArray(body.pages) || body.pages.length === 0) {
    throw httpError(400, "Es wurde kein Dokument übergeben.")
  }
  if (body.pages.length > MAX_PAGES) {
    throw httpError(413, `Das Dokument hat zu viele Seiten (maximal ${MAX_PAGES}).`)
  }
  const pageNumbers = new Set()
  let textLength = 0
  for (const page of body.pages) {
    if (!page || !Number.isInteger(page.pageNumber) || page.pageNumber < 1 ||
        page.pageNumber > MAX_PAGES || pageNumbers.has(page.pageNumber) ||
        typeof page.text !== "string") {
      throw httpError(400, "Ungültige Dokumentseiten.")
    }
    pageNumbers.add(page.pageNumber)
    textLength += page.text.length
    if (textLength > MAX_DOCUMENT_LENGTH) {
      throw httpError(413, `Der Dokumenttext ist zu lang (maximal ${MAX_DOCUMENT_LENGTH} Zeichen).`)
    }
  }
  if (textLength === 0) throw httpError(400, "Das Dokument enthält keinen Text.")

  const history = body.history === undefined ? [] : body.history
  if (!Array.isArray(history) || history.length > MAX_HISTORY_MESSAGES ||
      history.some((message) => !message ||
        !["user", "assistant"].includes(message.role) ||
        typeof message.content !== "string" || !message.content.trim() ||
        message.content.length > MAX_HISTORY_MESSAGE_LENGTH)) {
    throw httpError(400, "Ungültiger oder zu langer Chatverlauf.")
  }
  return { question, pages: body.pages, history, pageNumbers }
}

export function createApp({
  env = process.env,
  generateContent = null,
  createParser = (data) => new PDFParse({ data }),
  staticDir = fileURLToPath(new URL("../dist", import.meta.url))
} = {}) {
  const origins = allowedOrigins(env)
  const trustProxy = integerSetting(env, "TRUST_PROXY_HOPS", 0, 0)
  const dailyLimit = integerSetting(env, "GEMINI_DAILY_LIMIT", 100)
  const windowMs = integerSetting(env, "RATE_LIMIT_WINDOW_MS", 15 * 60 * 1000)
  const uploadLimit = integerSetting(env, "UPLOAD_RATE_LIMIT", 10)
  const askLimit = integerSetting(env, "ASK_RATE_LIMIT", 20)
  const app = express()
  app.disable("x-powered-by")
  app.set("trust proxy", trustProxy)
  app.use(cors({ origin: origins }))

  const makeLimiter = (limit) => rateLimit({
    windowMs,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { message: "Zu viele Anfragen. Bitte versuche es später erneut." }
  })
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_PDF_SIZE, files: 1, fields: 0 },
    fileFilter: (req, file, callback) => {
      if (file.mimetype !== "application/pdf" &&
          !file.originalname.toLowerCase().endsWith(".pdf")) {
        return callback(httpError(400, "Es sind nur PDF-Dateien erlaubt."))
      }
      callback(null, true)
    }
  })

  let dailyCount = 0
  let dailyReset = Date.now() + DAY_MS

  app.get("/api/health", (req, res) => {
    res.json({ message: "AI Study Assistant Backend läuft!" })
  })

  app.post("/api/upload", makeLimiter(uploadLimit), upload.single("pdf"), async (req, res) => {
    if (!req.file) throw httpError(400, "Keine PDF hochgeladen.")
    if (req.file.buffer.subarray(0, 5).toString("latin1") !== "%PDF-") {
      throw httpError(400, "Die Datei ist keine gültige PDF.")
    }

    let parser
    let result
    try {
      parser = createParser(req.file.buffer)
      const info = await parser.getInfo()
      if (info.total > MAX_PAGES) {
        throw httpError(413, `Das Dokument hat zu viele Seiten (maximal ${MAX_PAGES}).`)
      }
      result = await parser.getText()
    } catch (error) {
      if (error.expose) throw error
      throw httpError(422, "Die PDF konnte nicht gelesen werden. Ist sie beschädigt oder passwortgeschützt?")
    } finally {
      if (parser) await parser.destroy()
    }

    const pages = result.pages.map((page) => ({ pageNumber: page.num, text: page.text }))
    const totalLength = pages.reduce((total, page) => total + page.text.length, 0)
    if (totalLength > MAX_DOCUMENT_LENGTH || result.text.length > MAX_DOCUMENT_LENGTH) {
      throw httpError(413, `Der Dokumenttext ist zu lang (maximal ${MAX_DOCUMENT_LENGTH} Zeichen).`)
    }
    res.json({ filename: req.file.originalname, text: result.text, pages })
  })

  app.post("/api/ask", makeLimiter(askLimit), express.json({ limit: "2mb" }), async (req, res) => {
    const { question, pages, history, pageNumbers } = validateQuestion(req.body)
    if (!generateContent) throw httpError(503, "Die KI ist nicht konfiguriert.")

    const now = Date.now()
    if (now >= dailyReset) {
      dailyCount = 0
      dailyReset = now + DAY_MS
    }
    if (dailyCount >= dailyLimit) {
      res.set("Retry-After", String(Math.ceil((dailyReset - now) / 1000)))
      throw httpError(429, "Das tägliche KI-Anfragelimit ist erreicht. Bitte versuche es später erneut.")
    }
    dailyCount++

    const formattedDocument = pages.map((page) => `Seite ${page.pageNumber}:\n${page.text}`).join("\n\n")
    const contents = buildContents(history, question)
    contents[contents.length - 1].parts[0].text =
      `Dokument:\n${formattedDocument}\n\nFrage:\n${contents[contents.length - 1].parts[0].text}`
    let response
    try {
      response = await generateContent({
        model: GEMINI_MODEL,
        config: {
          temperature: 0.2,
          maxOutputTokens: 2048,
          systemInstruction: `
Beantworte die Fragen ausschließlich anhand des Dokuments.

Regeln:
- Erfinde keine Informationen oder Seitenzahlen.
- Falls die Antwort nicht im Dokument steht, sage das deutlich.
- Antworte in der Sprache der Frage.
- Berücksichtige bei Folgefragen den bisherigen Gesprächsverlauf.
- Gib die Antwort im Feld answer zurück.
- Gib die verwendeten Seitenzahlen im Array sources zurück.
- Falls keine Quelle vorhanden ist, gib ein leeres Array zurück.
`,
          responseMimeType: "application/json",
          responseSchema: {
            type: "OBJECT",
            properties: {
              answer: { type: "STRING" },
              sources: { type: "ARRAY", items: { type: "INTEGER" } }
            },
            required: ["answer", "sources"]
          }
        },
        contents
      })
    } catch (error) {
      if (error.status === 429) throw httpError(429, "Das Anfragelimit der KI ist erreicht. Bitte versuche es später erneut.")
      if (error.status === 401 || error.status === 403) throw httpError(503, "Die KI-Konfiguration ist ungültig.")
      if (error.status === 503) throw httpError(503, "Die KI ist gerade überlastet. Bitte versuche es gleich noch einmal.")
      throw httpError(502, "KI-Antwort konnte nicht generiert werden.")
    }

    let result
    if (typeof response?.text !== "string" || response.text.length > MAX_AI_RESPONSE_LENGTH) {
      throw httpError(502, "Die KI hat keine verwertbare Antwort geliefert.")
    }
    try {
      result = JSON.parse(response.text)
    } catch {
      throw httpError(502, "Die KI hat keine verwertbare Antwort geliefert.")
    }
    if (typeof result?.answer !== "string" || !result.answer.trim() ||
        result.answer.length > MAX_ANSWER_LENGTH || !Array.isArray(result.sources)) {
      throw httpError(502, "Die KI hat keine verwertbare Antwort geliefert.")
    }
    const sources = [...new Set(result.sources.filter((source) => pageNumbers.has(source)))].sort((a, b) => a - b)
    res.json({ answer: result.answer, sources })
  })

  app.use("/api", (req, res) => {
    res.status(404).json({ message: "API-Endpunkt nicht gefunden." })
  })
  app.use(express.static(staticDir))

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error)
    if (error.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({ message: `Die PDF ist zu groß (maximal ${MAX_PDF_SIZE / 1024 / 1024} MB).` })
    }
    if (error instanceof multer.MulterError) {
      return res.status(400).json({ message: "Ungültiger Datei-Upload." })
    }
    if (error.message === "Unexpected end of form" ||
        error.message === "Multipart: Boundary not found") {
      return res.status(400).json({ message: "Ungültiger Datei-Upload." })
    }
    if (error.type === "entity.too.large") {
      return res.status(413).json({ message: "Das Dokument ist zu groß für eine Anfrage." })
    }
    if (error.type === "entity.parse.failed") {
      return res.status(400).json({ message: "Ungültige Anfrage." })
    }
    if (error.expose) return res.status(error.status).json({ message: error.message })
    console.error("Unerwarteter Backend-Fehler.")
    res.status(500).json({ message: "Ein unerwarteter Fehler ist aufgetreten." })
  })

  return app
}
