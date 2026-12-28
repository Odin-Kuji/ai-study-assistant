import { useEffect, useRef, useState } from "react"
import "./App.css"

const API_URL = (import.meta.env.VITE_API_URL ?? "").replace(/\/+$/, "")
const MAX_PDF_SIZE = 10 * 1024 * 1024
const MAX_QUESTION_LENGTH = 1000
const MAX_HISTORY_MESSAGES = 10

const SUGGESTIONS = [
  "Fasse das Dokument kurz zusammen.",
  "Was sind die wichtigsten Begriffe?",
  "Erstelle drei Prüfungsfragen zum Inhalt."
]

// Anfrage an das Backend mit Zeitlimit und lesbaren Fehlermeldungen
async function request(path, options, timeoutMs) {
  const response = await fetch(`${API_URL}${path}`, {
    ...options,
    signal: AbortSignal.timeout(timeoutMs)
  })

  const data = await response.json().catch(() => null)

  if (!response.ok) {
    throw new Error(data?.message || (
      [502, 503, 504].includes(response.status)
        ? "Das Backend ist nicht erreichbar. Läuft der Server?"
        : "Ein Fehler ist aufgetreten."
    ))
  }

  return data
}

function getErrorMessage(error) {
  if (error.name === "TimeoutError") {
    return "Die Anfrage hat zu lange gedauert. Bitte versuche es erneut."
  }

  if (error instanceof TypeError) {
    return "Das Backend ist nicht erreichbar. Läuft der Server?"
  }

  return error.message
}

function formatFileSize(bytes) {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`
  }

  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

// Nur erfolgreich beantwortete Fragen werden als Verlauf mitgeschickt
function buildHistory(messages) {
  const history = []

  for (let i = 0; i < messages.length - 1; i++) {
    const message = messages[i]
    const next = messages[i + 1]

    if (message.role === "user" && next.role === "assistant" && !next.isError) {
      history.push(
        { role: "user", content: message.content },
        { role: "assistant", content: next.content }
      )
    }
  }

  return history.slice(-MAX_HISTORY_MESSAGES)
}

function App() {
  const [doc, setDoc] = useState(null)
  const [uploadStatus, setUploadStatus] = useState(null)
  const [isUploading, setIsUploading] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const [messages, setMessages] = useState([])
  const [question, setQuestion] = useState("")
  const [isAsking, setIsAsking] = useState(false)

  const fileInputRef = useRef(null)
  const messagesEndRef = useRef(null)
  const nextMessageId = useRef(0)

  const isBusy = isUploading || isAsking

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [messages, isAsking])

  function createMessage(message) {
    nextMessageId.current += 1
    return { id: nextMessageId.current, ...message }
  }

  async function uploadPDF(file) {
    if (!file || isBusy) {
      return
    }

    const isPdf =
      file.type === "application/pdf" ||
      file.name.toLowerCase().endsWith(".pdf")

    if (!isPdf) {
      setUploadStatus({ type: "error", text: "Bitte wähle eine PDF-Datei aus." })
      return
    }

    if (file.size > MAX_PDF_SIZE) {
      setUploadStatus({
        type: "error",
        text: `Die PDF ist zu groß (maximal ${MAX_PDF_SIZE / 1024 / 1024} MB).`
      })
      return
    }

    setIsUploading(true)
    setDoc(null)
    setMessages([])
    setQuestion("")
    setUploadStatus({ type: "info", text: "PDF wird verarbeitet..." })

    const formData = new FormData()
    formData.append("pdf", file)

    try {
      const data = await request(
        "/api/upload",
        { method: "POST", body: formData },
        60000
      )

      // Leere Seiten (z. B. reine Bilder) müssen nicht an die KI gesendet werden
      const pages = (data.pages || []).filter((page) => page.text?.trim())

      if (pages.length === 0) {
        setUploadStatus({
          type: "error",
          text: "Kein Text gefunden. Gescannte PDFs werden nicht unterstützt."
        })
        return
      }

      setDoc({
        name: file.name,
        size: file.size,
        pageCount: data.pages.length,
        pages
      })
      setUploadStatus(null)

    } catch (error) {
      console.error(error)
      setUploadStatus({ type: "error", text: getErrorMessage(error) })
    } finally {
      setIsUploading(false)
    }
  }

  async function askQuestion(text) {
    const trimmed = text.trim()

    if (!doc || !trimmed || isBusy) {
      return
    }

    const history = buildHistory(messages)

    setMessages((current) => [
      ...current,
      createMessage({ role: "user", content: trimmed })
    ])
    setQuestion("")
    setIsAsking(true)

    try {
      const data = await request(
        "/api/ask",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            question: trimmed,
            pages: doc.pages,
            history
          })
        },
        90000
      )

      setMessages((current) => [
        ...current,
        createMessage({
          role: "assistant",
          content: data.answer,
          sources: data.sources || []
        })
      ])

    } catch (error) {
      console.error(error)

      setMessages((current) => [
        ...current,
        createMessage({
          role: "assistant",
          content: getErrorMessage(error),
          isError: true,
          retryQuestion: trimmed
        })
      ])
    } finally {
      setIsAsking(false)
    }
  }

  function retryQuestion(text) {
    // Fehlgeschlagene Frage und Fehlermeldung entfernen und neu senden
    setMessages((current) => current.slice(0, -2))
    askQuestion(text)
  }

  function removeDocument() {
    setDoc(null)
    setMessages([])
    setQuestion("")
    setUploadStatus(null)
  }

  function handleFileChange(event) {
    const file = event.target.files[0]
    event.target.value = ""
    uploadPDF(file)
  }

  function handleDrop(event) {
    event.preventDefault()
    setIsDragging(false)
    uploadPDF(event.dataTransfer.files[0])
  }

  function handleSubmit(event) {
    event.preventDefault()
    askQuestion(question)
  }

  function handleKeyDown(event) {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      askQuestion(question)
    }
  }

  const lastMessage = messages[messages.length - 1]

  return (
    <div className="app">
      <header className="app-header">
        <div className="brand-mark" aria-hidden="true">AI</div>
        <div>
          <h1>AI Study Assistant</h1>
          <p>Lade deine Vorlesungsunterlagen hoch und stelle Fragen dazu.</p>
        </div>
      </header>

      <main className="layout">
        <aside className="panel document-panel">
          <h2>Dokument</h2>

          {doc ? (
            <div className="doc-card">
              <p className="doc-name" title={doc.name}>{doc.name}</p>
              <p className="doc-meta">
                {doc.pageCount} {doc.pageCount === 1 ? "Seite" : "Seiten"} · {formatFileSize(doc.size)}
              </p>
              <div className="doc-actions">
                <button
                  type="button"
                  className="button button-secondary"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isBusy}
                >
                  Ersetzen
                </button>
                <button
                  type="button"
                  className="button button-secondary"
                  onClick={removeDocument}
                  disabled={isBusy}
                >
                  Entfernen
                </button>
              </div>
            </div>
          ) : (
            <div
              className={`dropzone${isDragging ? " dropzone-active" : ""}`}
              onDragOver={(event) => {
                event.preventDefault()
                setIsDragging(true)
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={handleDrop}
            >
              <p>PDF hierher ziehen</p>
              <p className="hint">oder</p>
              <button
                type="button"
                className="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={isBusy}
              >
                {isUploading ? "Wird verarbeitet..." : "PDF auswählen"}
              </button>
              <p className="hint">Maximal {MAX_PDF_SIZE / 1024 / 1024} MB</p>
            </div>
          )}

          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,application/pdf"
            hidden
            onChange={handleFileChange}
          />

          {uploadStatus && (
            <p className={`status status-${uploadStatus.type}`} role="status">
              {uploadStatus.text}
            </p>
          )}
        </aside>

        <section className="panel chat-panel">
          <div className="chat-header">
            <h2>Chat</h2>
            <button
              type="button"
              className="button button-secondary"
              onClick={() => setMessages([])}
              disabled={messages.length === 0 || isBusy}
            >
              Neuer Chat
            </button>
          </div>

          <div className="messages" role="log" aria-live="polite">
            {messages.length === 0 && !isAsking && (
              <div className="empty-state">
                <p>
                  {doc
                    ? "Stelle eine Frage zu deinem Dokument. Folgefragen beziehen sich auf den bisherigen Chat."
                    : "Lade zuerst eine PDF hoch, um Fragen dazu zu stellen."}
                </p>

                {doc && (
                  <div className="suggestions">
                    {SUGGESTIONS.map((suggestion) => (
                      <button
                        key={suggestion}
                        type="button"
                        className="suggestion"
                        onClick={() => askQuestion(suggestion)}
                        disabled={isBusy}
                      >
                        {suggestion}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {messages.map((message) => (
              <div
                key={message.id}
                className={`message message-${message.role}${message.isError ? " message-error" : ""}`}
              >
                <span className="message-author">
                  {message.role === "user" ? "Du" : "KI"}
                </span>

                <div className="message-body">
                  <p>{message.content}</p>

                  {message.sources?.length > 0 && (
                    <div className="sources">
                      <h3>Quellen</h3>
                      <ul>
                        {message.sources.map((page) => (
                          <li key={page}>
                            {doc?.name} – Seite {page}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {message.isError && message === lastMessage && (
                    <button
                      type="button"
                      className="button button-secondary retry"
                      onClick={() => retryQuestion(message.retryQuestion)}
                      disabled={isBusy}
                    >
                      Erneut versuchen
                    </button>
                  )}
                </div>
              </div>
            ))}

            {isAsking && (
              <div className="message message-assistant">
                <span className="message-author">KI</span>
                <div className="message-body">
                  <span className="typing" aria-label="KI denkt nach">
                    <span></span>
                    <span></span>
                    <span></span>
                  </span>
                </div>
              </div>
            )}

            <div ref={messagesEndRef} />
          </div>

          <form className="composer" onSubmit={handleSubmit}>
            <textarea
              rows={2}
              placeholder={
                doc
                  ? "Was möchtest du über dein Dokument wissen?"
                  : "Lade zuerst eine PDF hoch"
              }
              aria-label="Deine Frage"
              value={question}
              maxLength={MAX_QUESTION_LENGTH}
              disabled={!doc || isUploading}
              onChange={(event) => setQuestion(event.target.value)}
              onKeyDown={handleKeyDown}
            />
            <button
              type="submit"
              className="button"
              disabled={!doc || !question.trim() || isBusy}
            >
              {isAsking ? "Denkt nach..." : "Senden"}
            </button>
          </form>
        </section>
      </main>
    </div>
  )
}

export default App
