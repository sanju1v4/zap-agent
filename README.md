# ZapResume x402 Gateway

> Built for the Algorand Builders hackathon (36 hours).

## What this is

[ZapResume](https://zapresume.de) is a live, WhatsApp-based AI resume product: send it your resume and a job description, and it returns an ATS score, a patch pack of targeted edits, and a tailored cover letter.

This project makes ZapResume **machine-payable**. It's an [x402](https://x402.org) payment gateway on **Algorand testnet** that lets autonomous AI agents pay **per call in USDC** to get those same deliverables — no human, no checkout page, no API key. An agent calls a paid endpoint, the gateway answers `402 Payment Required`, the agent signs a USDC payment, and on settlement the gateway returns the work.

The four payable routes:

| Route            | Price  | Returns                                    |
| ---------------- | ------ | ------------------------------------------ |
| `GET /score`     | $0.05  | ATS score against a job description        |
| `GET /patch`     | $0.10  | Targeted resume edits                      |
| `GET /cover-letter` | $0.12 | Tailored cover letter                    |
| `GET /apply`     | $0.27  | **Atomic bundle** of all three            |

## What we built during the hackathon vs. what existed before

**Before the hackathon** — the ZapResume product itself: the WhatsApp bot and the resume engine (ATS scoring, patch packs, cover-letter generation), already deployed as a Flask app. The engine's real work is exposed at `/internal/*` on that deployed backend.

**During the 36 hours** — everything in this `zapresume-gateway/` folder:

- **The x402 gateway** (`index.ts`) — a thin TypeScript policy layer in front of the existing Flask backend. It prices each route, enforces payment via x402, and proxies to Flask only after the facilitator confirms a valid on-chain payment. It never touches private keys.
- **Four payable routes**, including the atomic **`/apply`** bundle (score + patch + cover letter as one payment).
- **The paying agent** (`agent/`) — an autonomous buyer that discovers the price from a `402`, signs an Algorand USDC payment, and retries automatically.
- **The shared payment module** (`agent/payment.ts`) — the AVM signer construction, the auto-pay-on-402 flow, and the **allowlist guardrail** (`ALLOWED_PAYEES`): a real spend-control that refuses to pay any payee not explicitly trusted, before anything is signed. Imported by both the agent and the gateway.
- **The server-side `/run-agent` endpoint** — runs the full buyer flow on the gateway itself (mnemonic stays server-side, never sent to the browser) and returns the run as JSON, including the on-chain tx hash and post-settlement wallet balances.
- **The live demo UI** (`zapresume_agent_loop10.html`) — served at `/`, it drives one honest run entirely from the real `/run-agent` response: discovered price, payee, allowlist PASS/FAIL, tx hash, and the real deliverables.

The resume engine routes (`/internal/*`) themselves were **not** built here — they live on our already-deployed ZapResume Flask app.

## Architecture

```
AI agent ──402/pay──▶ x402 gateway (this folder) ──proxy──▶ ZapResume Flask backend ──▶ deliverables
                            │
                            └── payment verified & settled on Algorand testnet
                                via the GoPlausible facilitator
```

An agent calls a paid route; the gateway returns `402` with the price, payee, and asset; the agent signs a USDC payment; the GoPlausible facilitator verifies and settles it on Algorand testnet; the gateway then proxies the request to the ZapResume Flask backend and returns the result.

## How to run

**1. Configure the environment.** Copy `.env.example` to `.env` and fill in the values:

```bash
cp .env.example .env
```

Key variables (see `.env.example` for the full list and defaults):

- `ZAPRESUME_ALGO_ADDRESS` — the Algorand testnet address that **receives** payments.
- `FLASK_BASE_URL` — the deployed ZapResume backend the gateway proxies to.
- `FACILITATOR_URL` — defaults to the hosted GoPlausible facilitator.
- `PAYMENT_ASSET_ID` — defaults to `10458941` (Algorand testnet USDC).
- `AGENT_ALGO_MNEMONIC` — the buyer wallet's 25-word mnemonic (server-side only — for `/run-agent`; **never** commit a real one or expose it to the browser).
- `ALLOWED_PAYEES` — the allowlist the buyer enforces before paying.
- `PORT` — defaults to `4021`.

**2. Install and start the gateway:**

```bash
pnpm install
npx tsx index.ts
```

The gateway listens on `http://localhost:4021`.

**3. Open the demo UI:** visit **http://localhost:4021/** and click **Run Agent Zap**. The page calls `POST /run-agent` on the same origin and animates one real run — price, payee, allowlist check, on-chain tx, and the returned score / patch pack / cover letter.

*(A full live run also needs the ZapResume Flask backend reachable at `FLASK_BASE_URL` and the buyer wallet funded with testnet USDC + ALGO for fees. To run the standalone CLI agent instead: `cd agent && pnpm install && npx tsx agent.ts`.)*

## Note on the surrounding repository

This `zapresume-gateway/` folder was developed **inside the official Algorand [`x402-demo`](https://github.com/) repository**, which we used purely as the **SDK reference** (the `@x402/*` packages, example clients/servers, and network configuration). All original work for this hackathon submission lives in **this `zapresume-gateway/` folder** — the surrounding repo is the upstream reference, not our code.
