// ─────────────────────────────────────────────────────────────────────────────
// ZapResume x402 Payment Gateway
//
// A thin TypeScript "policy layer" that sits IN FRONT of the existing ZapResume
// Flask backend. Its only jobs are:
//   1. Decide which routes cost money and how much.
//   2. Enforce payment via the x402 protocol (HTTP 402 Payment Required).
//   3. Once the facilitator confirms a valid on-chain payment, proxy the agent's
//      request through to the Flask backend and stream the answer back.
//
// The gateway NEVER touches private keys and NEVER settles funds itself. It
// delegates verification + settlement to the GoPlausible facilitator. This keeps
// the trust surface tiny and is the whole point of x402: payments become a
// standard HTTP handshake instead of bespoke billing code.
//
// SDK usage (imports, versions, network literal, accept-config shape) is copied
// verbatim from the repo's reference example:
//   x402-examples/server/hono/index.ts        (imports + network literal + middleware shape)
//   x402-basic-tutorial/server/index.ts       (the `extra: { asset }` field for the ASA)
// ─────────────────────────────────────────────────────────────────────────────

import { config } from "dotenv";

// @x402/hono provides the Hono middleware that gates each route behind a payment.
// (paymentMiddleware = the gatekeeper; x402ResourceServer = the registry of which
//  payment scheme handles which network.) Both come from @x402/hono in the
// reference example, so we import them from the exact same place.
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";

// @x402/avm = the Algorand Virtual Machine scheme implementation. "exact/server"
// is the server-side half of the "exact" scheme (the buyer pays an exact amount).
import { ExactAvmScheme } from "@x402/avm/exact/server";

// @x402/core gives us the client that talks to the facilitator over HTTP.
import { HTTPFacilitatorClient } from "@x402/core/server";

import { Hono } from "hono";
import { serve } from "@hono/node-server";

// Shared buyer-side payment logic (signer construction + allowlist guardrail +
// auto-pay-on-402 flow), reused VERBATIM from the standalone buyer agent so the
// POST /run-agent route below behaves identically to running agent/agent.ts.
// It is imported from the agent package on purpose: that's where its buyer-side
// dependencies (@x402/axios, axios, algokit-utils) are installed, so they resolve
// against agent/node_modules regardless of which entrypoint pulls the module in.
import { runPaidRequest, parseAllowlist, PaymentError } from "./agent/payment.ts";

// Node fs/path helpers used only to serve the static demo page at GET /.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// Load .env into process.env before we read any config.
config();

// ── Configuration (all from env, with sensible defaults for the demo) ────────

// The Algorand testnet account that RECEIVES the USDC payments. This is your
// ZapResume wallet — the same ZAPRESUME_ALGO_ADDRESS that optin.py opts in to USDC.
const payToAddress = process.env.ZAPRESUME_ALGO_ADDRESS;
if (!payToAddress) {
    console.error("❌ ZAPRESUME_ALGO_ADDRESS environment variable is required (the wallet that gets paid)");
    process.exit(1);
}

// The facilitator verifies the buyer's signed payment and settles it on-chain.
// Defaults to the hosted GoPlausible facilitator so the demo runs out of the box.
const facilitatorUrl = process.env.FACILITATOR_URL ?? "https://facilitator.goplausible.xyz";

// The Algorand Standard Asset (ASA) used for payment. Default 10458941 = testnet
// USDC (the same asset optin.py opts in to). Sent as a number in the accept config.
const paymentAssetId = Number(process.env.PAYMENT_ASSET_ID ?? 10458941);

// Where the real ZapResume Flask backend lives. The gateway proxies to it AFTER
// payment is verified — Flask never sees an unpaid request.
const flaskBaseUrl = process.env.FLASK_BASE_URL ?? "http://localhost:5000";

const port = Number(process.env.PORT ?? 4021);

// ── /run-agent configuration (server-side buyer) ─────────────────────────────
//
// POST /run-agent makes the gateway play the BUYER: it runs the exact same x402
// payment flow the standalone agent uses, against this gateway's OWN /apply route.
// The two secrets it needs are read from the gateway's environment at request
// time and NEVER sent to or exposed in the browser:
//   AGENT_ALGO_MNEMONIC — the spending wallet's 25-word mnemonic (server-side only)
//   ALLOWED_PAYEES      — the allowlist the buyer enforces before paying
// Which endpoint the buyer hits (defaults to this gateway's own /apply) and the
// asset decimals (for pretty-printing the price) are configurable too.
const runAgentTargetUrl = process.env.RUN_AGENT_TARGET_URL ?? `http://localhost:${port}/apply`;
const runAgentAssetDecimals = Number(process.env.PAYMENT_ASSET_DECIMALS ?? 6);

// The sample resume + job description the server-side buyer submits to /apply.
// Mirrors the standalone agent's sample body so both produce comparable output.
const sampleApplication = {
    resume_text:
        "Alex Morgan — Backend Engineer. 5+ years building Python services and REST APIs. " +
        "Experience with PostgreSQL, Docker, and AWS. Shipped a payments service handling " +
        "millions of requests/day. B.S. Computer Science.",
    job_description:
        "We're hiring a Backend Engineer to own services end to end. Required: Python, " +
        "REST & GraphQL APIs, PostgreSQL, Docker, Kubernetes, Terraform, and CI/CD " +
        "(GitHub Actions). You'll provision infrastructure and improve deploy frequency.",
};

// The CAIP-2 network identifier for Algorand testnet. Copied verbatim (with
// `as const`) from x402-examples/server/hono/index.ts so the literal type lines
// up with what the SDK expects.
const NETWORK = "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=" as const;

// ── Wire up the resource server ──────────────────────────────────────────────

// The facilitator client is how this server asks "is this payment valid? settle it."
const facilitatorClient = new HTTPFacilitatorClient({ url: facilitatorUrl });

// Register the Algorand "exact" scheme for our network. The resource server uses
// this to know HOW to verify a payment claimed for the Algorand testnet network.
const server = new x402ResourceServer(facilitatorClient)
    .register(NETWORK, new ExactAvmScheme());

// ── Pricing helper ───────────────────────────────────────────────────────────

// Every route is priced identically in shape (USDC on Algorand testnet, paid to
// our wallet) and differs only in the dollar amount. This helper builds the
// `accepts` array so the four route definitions below stay DRY while still
// matching the exact accept-config shape from the reference examples:
//   { scheme, price, network, payTo, extra: { asset } }
function priced(price: string) {
    return [
        {
            scheme: "exact" as const,        // the "exact amount" payment scheme
            price,                            // human dollar string, e.g. "$0.05" — SDK converts to base units
            network: NETWORK,                 // Algorand testnet (CAIP-2)
            payTo: payToAddress,              // your ZapResume wallet receives the funds
            extra: { asset: paymentAssetId }, // which ASA to pay in (testnet USDC, id 10458941)
        },
    ];
}

// Absolute path to the static demo page served at GET / — resolved next to this
// module so it works regardless of the process working directory.
const agentLoopPagePath = join(dirname(fileURLToPath(import.meta.url)), "zapresume_agent_loop10.html");

// ── Post-settlement balance lookup (best-effort, read-only) ──────────────────
//
// After a payment settles, /run-agent enriches its response with the payer's real
// on-chain balances by querying the Algorand testnet indexer. This is purely
// informational and MUST NOT be able to fail the run: any error (network, parse,
// missing account) returns nulls so the successful payment is still reported.
const indexerUrl = process.env.INDEXER_URL ?? "https://testnet-api.algonode.cloud";

// One account's balances, in human-readable units (or null if the lookup failed).
type AgentBalances = { usdc: number | null; algo: number | null };

// Minimal shape we read from the account endpoint. We accept BOTH the indexer
// envelope ({ account: {...} }) and the algod top-level shape ({ amount, assets }).
type IndexerAccount = {
    amount?: number;
    assets?: Array<{ "asset-id": number; amount: number }>;
};

async function fetchAgentBalances(address: string | null): Promise<AgentBalances> {
    if (!address) return { usdc: null, algo: null };
    try {
        const res = await fetch(`${indexerUrl}/v2/accounts/${address}`);
        if (!res.ok) throw new Error(`indexer responded ${res.status}`);
        const data = (await res.json()) as { account?: IndexerAccount } & IndexerAccount;
        const account: IndexerAccount = data.account ?? data;

        // ALGO: microALGO → ALGO.
        const algo = (account.amount ?? 0) / 1e6;

        // USDC: the holding of our payment ASA, base units → human units (6 dp).
        const usdcAsset = (account.assets ?? []).find(a => a["asset-id"] === paymentAssetId);
        const usdc = usdcAsset ? usdcAsset.amount / 10 ** runAgentAssetDecimals : 0;

        return { usdc, algo };
    } catch (err) {
        console.error("Post-settlement balance lookup failed (returning nulls):", err);
        return { usdc: null, algo: null };
    }
}

const app = new Hono();

// ── Payment gate ─────────────────────────────────────────────────────────────
//
// paymentMiddleware maps "METHOD /path" → payment requirements. For any listed
// route, the middleware:
//   • returns 402 Payment Required (with the price + payTo + asset) if the request
//     arrives WITHOUT a valid payment, then
//   • verifies the payment with the facilitator on the retry and only THEN lets
//     the request fall through to the route handler below.
//
// The four ZapResume products, priced per the spec:
//   GET /score        $0.05   resume scoring
//   GET /patch        $0.10   targeted resume edits
//   GET /cover-letter $0.12   tailored cover letter
//   GET /apply        $0.27   bundle of all three (priced below the $0.27 sum to reward bundling)
app.use(
    paymentMiddleware(
        {
            "GET /score": {
                accepts: priced("$0.05"),
                description: "Score a resume against a job description",
                mimeType: "application/json",
            },
            "GET /patch": {
                accepts: priced("$0.10"),
                description: "Suggest targeted edits to better match the job",
                mimeType: "application/json",
            },
            "GET /cover-letter": {
                accepts: priced("$0.12"),
                description: "Generate a tailored cover letter",
                mimeType: "application/json",
            },
            "GET /apply": {
                accepts: priced("$0.27"),
                description: "Full application package: score + patch + cover letter",
                mimeType: "application/json",
            },
        },
        server,
    ),
);

// ── Proxy helper ─────────────────────────────────────────────────────────────
//
// By the time a handler runs, payment is already verified by the middleware above.
// This forwards the agent's request body (resume text + job description JSON) to
// the matching Flask endpoint and pipes Flask's response straight back.
//
// We read the RAW body and forward it as-is (rather than re-serializing) so the
// payload passes through untouched. The agent calls our route with a JSON body;
// Flask receives the identical bytes on its POST /internal/* endpoint.
async function proxyToFlask(c: import("hono").Context, flaskPath: string): Promise<Response> {
    const body = await c.req.text(); // raw request body from the paying agent (may be empty)

    try {
        const upstream = await fetch(`${flaskBaseUrl}${flaskPath}`, {
            method: "POST", // Flask exposes these as POST /internal/* per the spec
            headers: {
                "content-type": c.req.header("content-type") ?? "application/json",
            },
            // Only send a body if one was provided (avoids an empty-body GET edge case).
            ...(body.length ? { body } : {}),
        });

        // Pass Flask's status + content-type + payload back to the agent verbatim.
        // Returning a raw Response lets the x402 middleware still attach its
        // settlement/payment-proof headers to the final response.
        const text = await upstream.text();
        return new Response(text, {
            status: upstream.status,
            headers: {
                "content-type": upstream.headers.get("content-type") ?? "application/json",
            },
        });
    } catch (err) {
        // Flask down / unreachable: the payment already verified, so surface a
        // clear 502 rather than a silent failure.
        console.error(`Upstream proxy to ${flaskPath} failed:`, err);
        return c.json(
            { error: "Upstream ZapResume backend is unavailable", target: `${flaskBaseUrl}${flaskPath}` },
            502,
        );
    }
}

// ── Paid route handlers ──────────────────────────────────────────────────────
// Each GET (paid) maps to a Flask POST /internal/* (the actual work).
app.get("/score", c => proxyToFlask(c, "/internal/score"));
app.get("/patch", c => proxyToFlask(c, "/internal/patch"));
app.get("/cover-letter", c => proxyToFlask(c, "/internal/cover-letter"));
app.get("/apply", c => proxyToFlask(c, "/internal/apply")); // bundles score + patch + cover-letter

// Free, unpaid health check — handy for demos and uptime probes.
app.get("/health", c => c.json({ ok: true, service: "zapresume-gateway", port }));

// Serve the agent demo page at GET / — open http://localhost:<port>/ in a browser.
// The page's JavaScript calls POST /run-agent on this same origin to drive a real
// run. Read from disk per request so HTML tweaks show up on refresh (no restart).
// This is a plain static route; it does not touch the paid routes or /run-agent.
app.get("/", c => {
    try {
        return c.html(readFileSync(agentLoopPagePath, "utf8"));
    } catch (err) {
        console.error("Could not read the demo page:", err);
        return c.text("zapresume_agent_loop10.html was not found next to the gateway.", 500);
    }
});

// ── POST /run-agent — server-side buyer (real x402 payment) ──────────────────
//
// Runs the buyer side of x402 ENTIRELY on the server: it reuses the same payment
// logic as agent/agent.ts (AVM signer from AGENT_ALGO_MNEMONIC, ALLOWED_PAYEES
// allowlist check, auto-pay-on-402) to call this gateway's own /apply with a
// sample resume + job description, then returns the result as JSON.
//
// This route is NOT in the paymentMiddleware map above, so it is itself free and
// the existing paid GET routes are unchanged. The spending mnemonic is read from
// the environment here, used only to build the signer inside runPaidRequest, and
// is NEVER returned to or exposed in the browser.
//
// Success →  { ok: true, price, payTo, allowlistPassed, txHash, network, payer, deliverables }
// Failure →  { ok: false, error, stage }   (stage: "config" | "signing" | "allowlist" | "payment")
app.post("/run-agent", async c => {
    // Server-side only. Read the spending wallet's mnemonic from the gateway's
    // environment. It never crosses the network boundary to the client.
    const mnemonic = process.env.AGENT_ALGO_MNEMONIC;
    if (!mnemonic) {
        return c.json(
            {
                ok: false,
                error: "AGENT_ALGO_MNEMONIC is not set on the gateway (the server-side spending wallet). Set it in the gateway's .env — never send it from the browser.",
                stage: "config",
            },
            500,
        );
    }

    // Parse the allowlist (the spend-control guardrail). Bad/missing config fails
    // here, before any wallet is touched.
    let allowedPayees: Set<string>;
    try {
        allowedPayees = parseAllowlist(process.env.ALLOWED_PAYEES);
    } catch (err) {
        const stage = err instanceof PaymentError ? err.stage : "config";
        return c.json({ ok: false, error: err instanceof Error ? err.message : String(err), stage }, 500);
    }

    try {
        // The real payment flow — identical to the standalone agent. No logger is
        // passed (the route returns structured JSON instead of printing).
        const outcome = await runPaidRequest({
            mnemonic,
            allowedPayees,
            url: runAgentTargetUrl,
            body: sampleApplication,
            network: NETWORK,
            assetDecimals: runAgentAssetDecimals,
        });

        // After settlement, look up the payer's post-payment balances. Best-effort:
        // fetchAgentBalances swallows its own errors and returns nulls, so this can
        // never turn a successful run into a failure.
        const balances = await fetchAgentBalances(outcome.payer);

        return c.json({
            ok: true,
            price: outcome.price,
            payTo: outcome.payTo,
            allowlistPassed: outcome.allowlistPassed,
            txHash: outcome.txHash,
            network: outcome.network,
            payer: outcome.payer,
            deliverables: outcome.deliverables,
            agentUsdcBalance: balances.usdc,
            agentAlgoBalance: balances.algo,
        });
    } catch (err) {
        // Map the failure to its stage so the UI can show exactly where the spend
        // was refused or failed. An allowlist refusal is an expected demo outcome,
        // so it returns 200 with ok:false; a real payment/upstream failure is a 502.
        const stage = err instanceof PaymentError ? err.stage : "payment";
        const error = err instanceof Error ? err.message : String(err);
        const status = stage === "allowlist" ? 200 : 502;
        return c.json({ ok: false, error, stage }, status);
    }
});

serve({
    fetch: app.fetch,
    port,
});

console.log(`ZapResume x402 gateway listening at http://localhost:${port}`);
console.log(`  → proxying paid requests to Flask backend at ${flaskBaseUrl}`);
console.log(`  → payments: asset ${paymentAssetId} on ${NETWORK}`);
console.log(`  → facilitator: ${facilitatorUrl}`);
console.log(`  → POST /run-agent runs a server-side x402 buyer against ${runAgentTargetUrl}`);
console.log(`  → open http://localhost:${port}/ for the agent demo page`);
