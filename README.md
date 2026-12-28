# AI Study Assistant

An AI-powered full-stack web application that helps students understand and explore PDF documents through conversational questions and answers.

## Preview

![AI Study Assistant Dashboard](screenshots/dashboard.png)

## Features

- PDF upload and automatic text extraction
- AI-powered document-based questions and answers
- Conversational context for follow-up questions
- Page references checked against available document pages
- Input validation and error handling
- API rate limiting and configurable usage limits
- 12 automated backend tests

## Tech Stack

| Area | Technologies |
|---|---|
| Frontend | React, JavaScript, Vite, CSS |
| Backend | Node.js, Express |
| Artificial Intelligence | Google Gemini API |
| PDF Processing | Multer, pdf-parse |
| Security | CORS, Express Rate Limit, Environment Variables |
| Testing | Node.js Test Runner |

## Project Architecture

Browser → React Frontend → Express REST API → Gemini API

The backend extracts PDF content, validates requests and communicates with Gemini without exposing the API key to the browser. 

## Local setup

Use Node.js 22.12 or newer and npm.

1. Run `npm install`.
2. Copy `.env.example` to `.env` and set `GEMINI_API_KEY` to a backend-only key.
3. Run `npm run dev`. This starts both the backend and Vite.
4. Open the Vite URL shown in the terminal. Vite forwards `/api` requests to
   the backend, even if it selects a different frontend port.

Stop any previously started copies first if the backend port is already in use.
`npm run server` and `npm run dev:client` remain available for running the
backend and frontend separately.

The backend script loads `.env` if present; a hosting provider can supply
environment variables instead, with no `.env` file. Never commit `.env` or
put the Gemini key in a `VITE_` variable. Vite embeds `VITE_` variables in
public browser assets.

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3001` | Backend listening port. |
| `GEMINI_API_KEY` | unset | Backend-only Gemini API key. Without it, questions return 503. |
| `CORS_ORIGINS` | `http://localhost:5173` | For separate-origin deployments: comma-separated exact browser origins, e.g. `https://portfolio.example`. No wildcard, path, or trailing slash. |
| `TRUST_PROXY_HOPS` | `0` | Number of trusted reverse-proxy hops. Configure this only for the actual hosting topology. |
| `GEMINI_DAILY_LIMIT` | `100` | Maximum Gemini attempts per backend process per 24-hour window. Failed upstream calls count; invalid requests do not. |
| `RATE_LIMIT_WINDOW_MS` | `900000` | Per-IP rate-limit window in milliseconds. |
| `UPLOAD_RATE_LIMIT` | `10` | Upload attempts per IP per window. |
| `ASK_RATE_LIMIT` | `20` | Question attempts per IP per window. |
| `VITE_API_URL` | empty | Optional public backend base URL for separate-origin deployments, configured when the frontend is built. Empty uses the frontend's origin. |

Numeric limits must be positive integers; `TRUST_PROXY_HOPS` may also be zero.
An invalid configuration prevents the backend from starting.

The backend accepts PDFs up to 10 MB and 100 pages, with at most 200,000
characters of extracted document text. Questions are limited to 1,000
characters and the last 10 history messages to 4,000 characters each. Gemini
output is capped at 2,048 tokens and answers at 4,000 characters.

## Public deployment

For the recommended single-service deployment, run `npm install` and
`npm run build` in the hosting provider's build step, then `npm start` as
the start command. Express serves the built frontend and the API on the
provider's `PORT`. Leave `VITE_API_URL` unset or empty when building. Configure
`GEMINI_API_KEY` as a backend-only secret in the hosting provider, and use
HTTPS. The build requires development dependencies.

For a separate frontend and backend, set `VITE_API_URL` to the public backend
URL before building and set `CORS_ORIGINS` on the backend to the exact
frontend origin.

### Security requirements

- Set `GEMINI_API_KEY` as a backend secret and restrict the key and its Gemini
  project permissions and quotas in Google Cloud. Monitor usage and billing;
  configure budget alerts and appropriate provider-side quotas.
- For separate-origin deployments, configure `CORS_ORIGINS` and `VITE_API_URL`
  as described above. CORS is a browser policy, not authentication: direct
  clients can still call the API.
- Set `TRUST_PROXY_HOPS` to the correct number only when the backend is behind
  trusted proxies that overwrite forwarding headers. Prevent direct access
  that bypasses those proxies, or clients may spoof their IP addresses. With
  no trusted proxy, leave it at `0`.
- Both rate limits and the daily Gemini cap are in memory, apply separately
  to each process, and reset on restart. The 24-hour window starts when the
  process starts or when the first request arrives after a window expires.
  For multiple instances or reliable spending control, use shared,
  infrastructure-level rate limits and quotas; consider a WAF or other
  anti-abuse service. These limits do not authenticate users or stop
  distributed abuse.
- PDF parsing and public AI requests still carry resource-exhaustion and prompt
  injection risks. Use hosting resource limits and monitoring, and do not rely
  on model responses or page references as verified facts. Uploaded document
  text and conversation history are sent to Gemini; tell users not to upload
  confidential material and review the provider's data policies.

## Checks

```sh
npm test
npm run lint
npm run build
npm audit
```

Backend tests mock Gemini and do not consume API credits. They also exercise
real PDF extraction, request validation, CORS, limits, the Vite proxy, serving
the frontend, and startup without a local `.env` file.
