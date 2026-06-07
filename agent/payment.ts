// ─────────────────────────────────────────────────────────────────────────────
// Shared x402 buyer-side payment logic
//
// This module is the SINGLE source of truth for "how do we pay a gateway over
// x402". It is imported by BOTH:
//   • agent/agent.ts            — the standalone CLI buyer agent, and
//   • ../index.ts (/run-agent)  — the gateway running the same flow server-side.
//
// Keeping it here (inside the agent package) means its buyer-side dependencies
// (@x402/axios, axios, @algorandfoundation/algokit-utils) resolve against
// agent/node_modules no matter which entrypoint imports the module — Node module
// resolution walks up from THIS file's directory, not the caller's.
//
// What lives here (the exact same logic the agent always used):
//   1. Derive an AVM signer from a 25-word mnemonic (AGENT_ALGO_MNEMONIC).
//   2. A 402 selector that discovers the price AND enforces the ALLOWED_PAYEES
//      allowlist before anything is signed (the spend-control guardrail).
//   3. The auto-pay-on-402 flow: wrap axios so a 402 is answered by signing the
//      payment and retrying, then read the settlement (on-chain tx hash) header.
//
// SECURITY: the mnemonic is only ever read here, server-side, to build the
// signer. It is never logged, persisted, returned, or sent to a browser.
// ─────────────────────────────────────────────────────────────────────────────

// @x402/axios gives us the same building blocks as the reference axios client:
//   x402Client            — holds the registered payment scheme(s) + selector
//   wrapAxiosWithPayment  — adds the 402 interceptor that auto-pays + retries
//   x402HTTPClient        — decodes the settlement header on the final response
import { x402Client, wrapAxiosWithPayment, x402HTTPClient } from "@x402/axios";

// @x402/avm = the Algorand Virtual Machine payment scheme. "exact/client" is the
// buyer-side half (we pay an exact amount). toClientAvmSigner turns a base64
// signing key into the signer the scheme uses.
import { toClientAvmSigner } from "@x402/avm";
import { ExactAvmScheme } from "@x402/avm/exact/client";

// @x402/core types: PaymentRequirements is the shape of one payment option;
// SelectPaymentRequirements is the signature of the selector we hand to x402Client.
import type { PaymentRequirements } from "@x402/core/types";
import type { SelectPaymentRequirements } from "@x402/core/client";

import axios from "axios";

// algokit-utils helpers to derive an Ed25519 signing key from a 25-word mnemonic —
// identical to the reference axios client's getSecretKeyFromMnemonic().
import { seedFromMnemonic } from "@algorandfoundation/algokit-utils/algo25";
import {
    ed25519SigningKeyFromWrappedSecret,
    type WrappedEd25519Seed,
} from "@algorandfoundation/algokit-utils/crypto";

// ── Network identifier ───────────────────────────────────────────────────────
// The CAIP-2 network id for Algorand testnet. This is the SAME literal the
// gateway registers in index.ts — the buyer's registered network must match the
// network advertised in the 402 for the scheme to engage. Exported so both
// callers share one definition.
export const ALGORAND_TESTNET_NETWORK =
    "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=" as const;

// `Network` in @x402/core is the template-literal type `${string}:${string}`.
type Network = `${string}:${string}`;

// ── Staged error ─────────────────────────────────────────────────────────────
// Every failure carries the STAGE it happened at so a UI can show exactly where
// (and why) a spend was refused or failed:
//   "config"    — bad/missing configuration (mnemonic, allowlist)
//   "signing"   — the mnemonic could not be turned into a signer
//   "allowlist" — the payTo address was not on ALLOWED_PAYEES → refused, nothing signed
//   "payment"   — the request, signing, settlement, or upstream call failed
export type PaymentStage = "config" | "signing" | "allowlist" | "payment";

export class PaymentError extends Error {
    readonly stage: PaymentStage;
    constructor(message: string, stage: PaymentStage) {
        super(message);
        this.name = "PaymentError";
        this.stage = stage;
    }
}

// ── Allowlist parsing ────────────────────────────────────────────────────────
// Parse the comma-separated ALLOWED_PAYEES env value into a Set. Throws a
// "config"-stage PaymentError when missing/empty so callers fail loudly and
// early, before any wallet is touched.
export function parseAllowlist(raw: string | undefined): Set<string> {
    if (!raw) {
        throw new PaymentError(
            "ALLOWED_PAYEES is required (comma-separated list of payTo addresses this agent may pay).",
            "config",
        );
    }
    const allowed = new Set(
        raw
            .split(",")
            .map(a => a.trim())
            .filter(Boolean),
    );
    if (allowed.size === 0) {
        throw new PaymentError(
            "ALLOWED_PAYEES is set but empty after parsing. Provide at least one address.",
            "config",
        );
    }
    return allowed;
}

// ── Price formatting helper ──────────────────────────────────────────────────
// The 402 advertises the price in base units (a string). Render it as dollars for
// humans, assuming `assetDecimals`. Returns e.g. "$0.27 (270000 base units)".
export function formatPrice(amountBaseUnits: string, assetDecimals: number): string {
    try {
        const base = BigInt(amountBaseUnits);
        const divisor = BigInt(10) ** BigInt(assetDecimals);
        const whole = base / divisor;
        const frac = (base % divisor).toString().padStart(assetDecimals, "0");
        return `$${whole}.${frac} (${amountBaseUnits} base units)`;
    } catch {
        return `${amountBaseUnits} base units`;
    }
}

// ── Mnemonic → base64 signing key (32-byte seed + 32-byte pubkey) ─────────────
// Identical to the reference axios client. The mnemonic is never logged or
// persisted; the derived key stays in memory only for the lifetime of the call.
export async function getSecretKeyFromMnemonic(mnemonic: string): Promise<string> {
    const seed = seedFromMnemonic(mnemonic);
    const seedCopy = new Uint8Array(seed);
    const wrappedSeed: WrappedEd25519Seed = {
        unwrapEd25519Seed: async () => seed,
        wrapEd25519Seed: async () => { },
    };
    const wrappedSecret = await ed25519SigningKeyFromWrappedSecret(wrappedSeed);
    return Buffer.concat([
        Buffer.from(seedCopy),
        Buffer.from(wrappedSecret.ed25519Pubkey),
    ]).toString("base64");
}

// ── Options + outcome ────────────────────────────────────────────────────────

export interface RunPaidRequestOptions {
    /** The buyer's 25-word Algorand mnemonic (server-side only — never exposed). */
    mnemonic: string;
    /** Allowlist of payTo addresses this buyer is permitted to pay. */
    allowedPayees: Set<string>;
    /** Full URL of the paid endpoint to call (e.g. the gateway's /apply). */
    url: string;
    /** Request body forwarded to the endpoint (sample resume + job description). */
    body: unknown;
    /** CAIP-2 network of the payment scheme. Defaults to Algorand testnet. */
    network?: Network;
    /** Decimals of the payment asset, for pretty-printing the price. Defaults to 6. */
    assetDecimals?: number;
    /** Optional progress logger (the CLI passes console.log; the route omits it). */
    logger?: (message: string) => void;
}

export interface PaymentOutcome {
    /** Human-readable price discovered from the 402, e.g. "$0.27 (270000 base units)". */
    price: string | null;
    /** The payTo address advertised in the 402. */
    payTo: string | null;
    /** Whether payTo passed the allowlist check (always true on success). */
    allowlistPassed: boolean;
    /** On-chain settlement transaction hash, if the response carried a settlement header. */
    txHash: string | null;
    /** Network the settlement reported (CAIP-2). */
    network: string | null;
    /** The paying wallet's address. */
    payer: string | null;
    /** The deliverables the gateway returned (forwarded from the Flask backend). */
    deliverables: unknown;
}

// Pull the most useful message out of an unknown error: prefer the gateway's JSON
// error body, then the error message, then a string cast.
function describeError(err: unknown): string {
    const anyErr = err as { response?: { data?: { error?: unknown } }; message?: unknown };
    const bodyError = anyErr?.response?.data?.error;
    if (typeof bodyError === "string" && bodyError) return bodyError;
    if (typeof anyErr?.message === "string" && anyErr.message) return anyErr.message;
    return String(err);
}

// ── The auto-pay-on-402 flow ─────────────────────────────────────────────────
//
// Runs the full buyer side once: build the signer, install the allowlist
// guardrail, fire the request, auto-pay the 402, and read the settlement. Returns
// a structured PaymentOutcome on success; throws a staged PaymentError on failure
// (so callers can branch on `.stage`). This is the SAME flow the agent has always
// run — the CLI and the gateway route now share it byte-for-byte.
export async function runPaidRequest(opts: RunPaidRequestOptions): Promise<PaymentOutcome> {
    const log = opts.logger ?? (() => { });
    const network: Network = opts.network ?? ALGORAND_TESTNET_NETWORK;
    const assetDecimals = opts.assetDecimals ?? 6;

    // (1) Build the AVM signer from the mnemonic (env only, never hardcoded).
    let avmSigner: ReturnType<typeof toClientAvmSigner>;
    try {
        const secretKey = await getSecretKeyFromMnemonic(opts.mnemonic);
        avmSigner = toClientAvmSigner(secretKey);
    } catch (err) {
        throw new PaymentError(
            `failed to derive a signer from the mnemonic: ${describeError(err)}`,
            "signing",
        );
    }
    log(`   Buyer wallet (spender): ${avmSigner.address}`);

    // Mutable state the selector writes to, so we can report price/payTo/allowlist
    // even when the request later throws.
    const state = {
        price: null as string | null,
        payTo: null as string | null,
        allowlistPassed: false,
        allowlistRefused: false,
    };

    // (2) The spend-control guardrail. x402Client calls this when a 402 arrives,
    // handing us every payment option. We discover the price, then REFUSE to pay
    // any payee not on the allowlist. Throwing here aborts before any signature is
    // produced — no key is touched, no funds move.
    const selectAndGuardPayment: SelectPaymentRequirements = (
        _x402Version: number,
        requirements: PaymentRequirements[],
    ): PaymentRequirements => {
        const selected = requirements[0]; // the gateway advertises a single option per route
        if (!selected) {
            throw new PaymentError(
                "gateway returned a 402 with no payment options to choose from.",
                "payment",
            );
        }

        state.price = formatPrice(selected.amount, assetDecimals);
        state.payTo = selected.payTo;
        log(`💲 Discovered price: ${state.price}`);
        log(`   payTo:   ${selected.payTo}`);
        log(`   network: ${selected.network}`);
        log(`   asset:   ${selected.asset}`);

        if (!opts.allowedPayees.has(selected.payTo)) {
            state.allowlistRefused = true;
            log(`🛑 Allowlist check: FAIL — refusing to pay un-allowlisted address ${selected.payTo}`);
            log(`   Allowed payees: ${[...opts.allowedPayees].join(", ")}`);
            throw new PaymentError(
                `refusing to pay un-allowlisted address ${selected.payTo} — add it to ALLOWED_PAYEES to authorize this spend`,
                "allowlist",
            );
        }

        state.allowlistPassed = true;
        log(`✅ Allowlist check: PASS — ${selected.payTo} is an approved payee.`);
        return selected;
    };

    // (3) Create the x402 client (register the AVM "exact" scheme for our network
    // and install the guardrail selector), wrap axios so 402s auto-pay + retry,
    // then fire the request.
    const client = new x402Client(selectAndGuardPayment).register(
        network,
        new ExactAvmScheme(avmSigner),
    );
    const api = wrapAxiosWithPayment(axios.create(), client);

    log(`🌐 Requesting ${opts.url} (expecting a 402, then auto-paying)…`);
    try {
        // Let TS infer the AxiosResponse type from the call (an explicit
        // ReturnType annotation collapses to `unknown` on this overloaded method).
        const response = await api.request({
            method: "get",
            url: opts.url,
            data: opts.body,
            headers: { "content-type": "application/json" },
        });

        // ── Settlement details: the on-chain tx hash ──
        const settlement = new x402HTTPClient(client).getPaymentSettleResponse(
            name => response.headers[name.toLowerCase()],
        );

        return {
            price: state.price,
            payTo: state.payTo,
            allowlistPassed: state.allowlistPassed,
            txHash: settlement?.transaction ?? null,
            network: settlement?.network ?? null,
            payer: settlement?.payer ?? avmSigner.address,
            deliverables: response.data,
        };
    } catch (err) {
        // The allowlist refusal is thrown from inside the interceptor; the axios
        // wrapper may re-wrap it, so re-key the stage from our captured state.
        if (state.allowlistRefused) {
            throw new PaymentError(
                `refusing to pay un-allowlisted address ${state.payTo} — add it to ALLOWED_PAYEES to authorize this spend`,
                "allowlist",
            );
        }
        if (err instanceof PaymentError) throw err;
        throw new PaymentError(describeError(err), "payment");
    }
}
