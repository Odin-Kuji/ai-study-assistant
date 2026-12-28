import { GoogleGenAI } from "@google/genai"
import { createApp } from "./app.js"

const portText = process.env.PORT || "3001"
if (!/^\d+$/.test(portText) || Number(portText) > 65535) {
  throw new Error("PORT muss eine gültige Portnummer sein.")
}
const port = Number(portText)
const apiKey = process.env.GEMINI_API_KEY

if (!apiKey) {
  console.warn("Warnung: GEMINI_API_KEY ist nicht gesetzt. Fragen können nicht beantwortet werden.")
}

const ai = apiKey ? new GoogleGenAI({ apiKey }) : null
const app = createApp({
  generateContent: ai ? (request) => ai.models.generateContent(request) : null
})

app.listen(port, () => {
  console.log(`Backend läuft auf Port ${port}`)
})
