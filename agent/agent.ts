// ─────────────────────────────────────────────────────────────────────────────
// ZapResume buyer agent (CLI)
//
// This is the OTHER side of the gateway: an autonomous agent that wants the
// "/apply" deliverable (score + patch + cover letter) and is willing to pay the
// $0.27 the gateway charges. It speaks the x402 protocol:
//
//   1. It calls GET /apply with no payment.
//   2. The gateway answers 402 Payment Required with payment requirements
//      (price, payTo address, asset, network).
//   3. BEFORE signing anything, the agent checks the payTo address against an
//      allowlist (ALLOWED_PAYEES). If the payee isn't on the list it refuses and
//      throws — this is a real spend-control guardrail, not decoration.
//   4. If the payee is allowed, the @x402/axios wrapper signs an Algorand USDC
//      payment with the agent's AVM key and retries the request automatically.
//   5. The gateway verifies/settles via the facilitator and returns the
//      deliverables plus a settlement header containing the on-chain tx hash.
//
// All of the actual payment mechanics (signer construction, the allowlist
// guardrail, the auto-pay-on-402 flow) now live in ./payment.ts so the gateway's
// POST /run-agent route can reuse the EXACT same logic. This file is just the CLI
// wrapper: it reads config from the environment and pretty-prints the result.
// ─────────────────────────────────────────────────────────────────────────────

import { config } from "dotenv";

import {
    runPaidRequest,
    parseAllowlist,
    PaymentError,
    ALGORAND_TESTNET_NETWORK,
} from "./payment.ts";

// Load .env into process.env before reading any config.
config();

// ── Configuration (all from env) ─────────────────────────────────────────────

// REQUIRED. The agent's own 25-word Algorand testnet mnemonic. This is the wallet
// that SPENDS the USDC. It MUST come from the environment and must never be
// hardcoded or committed — see .env.example.
const agentMnemonic = process.env.AGENT_ALGO_MNEMONIC;
if (!agentMnemonic) {
    console.error("❌ AGENT_ALGO_MNEMONIC is required (the agent's spending wallet mnemonic). Set it in .env — never hardcode it.");
    process.exit(1);
}

// REQUIRED. Comma-separated allowlist of payTo addresses the agent is permitted to
// pay. The 402's payTo must be one of these or the agent refuses. This is the
// spend-control guardrail: even though payment is automatic, money only ever
// leaves the wallet toward an address we explicitly trust.
let allowedPayees: Set<string>;
try {
    allowedPayees = parseAllowlist(process.env.ALLOWED_PAYEES);
} catch (err) {
    console.error("❌", err instanceof Error ? err.message : err);
    process.exit(1);
}

// Where the gateway lives, and which paid endpoint we want. Defaults match the
// gateway's defaults so the demo runs out of the box.
const gatewayUrl = process.env.GATEWAY_URL ?? "http://localhost:4021";
const endpointPath = process.env.ENDPOINT_PATH ?? "/apply";
const url = `${gatewayUrl}${endpointPath}`;

// The same facilitator the gateway uses to verify + settle. The buyer agent does
// NOT call the facilitator directly (settlement is the gateway's job) — we read it
// here only to print that both sides target the same facilitator.
const facilitatorUrl = process.env.FACILITATOR_URL ?? "https://facilitator.goplausible.xyz";

// Assumed decimals for the payment asset, used purely to pretty-print the price in
// dollars. Testnet USDC (asset 10458941) has 6 decimals.
const assetDecimals = Number(process.env.PAYMENT_ASSET_DECIMALS ?? 6);

// A sample resume + job description. The gateway forwards this JSON body verbatim
// to the Flask backend's POST /internal/apply.
const sampleBody = {
    resume_text:
        "Alex Morgan — Backend Engineer. 5+ years building Python services and REST APIs. " +
        "Experience with PostgreSQL, Docker, and AWS. Shipped a payments service handling " +
        "millions of requests/day. B.S. Computer Science.",
    job_description:
        "We're hiring a Backend Engineer to own services end to end. Required: Python, " +
        "REST & GraphQL APIs, PostgreSQL, Docker, Kubernetes, Terraform, and CI/CD " +
        "(GitHub Actions). You'll provision infrastructure and improve deploy frequency.",
};

// ── Main flow ────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
    console.log("🤖 ZapResume buyer agent starting up\n");
    console.log(`   Facilitator (used by gateway to settle): ${facilitatorUrl}`);
    console.log(`   Allowlist (${allowedPayees.size}): ${[...allowedPayees].join(", ")}\n`);

    // Delegate to the shared payment logic. The logger prints the same
    // price-discovery and allowlist lines the agent has always shown.
    const outcome = await runPaidRequest({
        mnemonic: agentMnemonic!,
        allowedPayees,
        url,
        body: sampleBody,
        network: ALGORAND_TESTNET_NETWORK,
        assetDecimals,
        logger: msg => console.log(msg),
    });

    // ── Settlement details: the on-chain tx hash ──
    if (outcome.txHash) {
        console.log("\n💰 Payment settled on-chain:");
        console.log(`   tx hash: ${outcome.txHash}`);
        console.log(`   network: ${outcome.network}`);
        if (outcome.payer) console.log(`   payer:   ${outcome.payer}`);
    } else {
        console.log("\n⚠️  No settlement header on the response (payment may not have been required).");
    }

    // ── Deliverables ──
    console.log("\n📦 Deliverables returned by the gateway:");
    console.log(JSON.stringify(outcome.deliverables, null, 2));
}

main().catch(error => {
    // Surface the staged refusal/error message (including our allowlist refusal).
    if (error instanceof PaymentError) {
        console.error(`\n❌ [${error.stage}]`, error.message);
    } else {
        console.error("\n❌", error?.response?.data?.error ?? error?.message ?? error);
    }
    process.exit(1);
});
