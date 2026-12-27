import { NextRequest, NextResponse } from "next/server";
import Stripe from "stripe";
import { confirmScreeningPayment, invalidateScreeningPayment } from "../../../lib/providerScreening";
import { confirmChangeOrderPayment } from "../../../lib/changeOrderPayments";
import { createClient } from "@supabase/supabase-js";
import { returnReferralCheckout, attachReferralCheckout, type ReferralCheckout } from "../../../lib/referralCheckout";
import { validateBasePaymentSnapshot } from "../../../lib/basePaymentSnapshot";

export const runtime = "nodejs";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

// The two destinations share a Stripe sandbox. A signature authenticates
// Stripe, not ownership of an order. Require local evidence before dispatch.
async function ownsEvent(event: Stripe.Event) {
  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
  if (event.type === "charge.refunded" || event.type.startsWith("charge.dispute.")) {
    const ref = (event.data.object as Stripe.Dispute).charge;
    const charge = event.type === "charge.refunded" ? event.data.object as Stripe.Charge :
      await stripe.charges.retrieve(typeof ref === "string" ? ref : ref.id);
    const pi = charge.payment_intent;
    if (!pi) return false;
    const intent = typeof pi === "string" ? await stripe.paymentIntents.retrieve(pi) : pi;
    const m = intent.metadata;
    if (m.payment_type !== "provider_verification" || !m.screening_id || !m.provider_id) return false;
    const { data, error } = await db.from("provider_screenings").select("stripe_session_id,stripe_payment_intent_id")
      .eq("id", m.screening_id).eq("provider_id", m.provider_id).maybeSingle();
    if (error) throw error;
    if (!data) return false;
    if (data.stripe_payment_intent_id) return data.stripe_payment_intent_id === intent.id;
    if (!data.stripe_session_id) throw new Error("Awaiting session");
    const session = await stripe.checkout.sessions.retrieve(data.stripe_session_id);
    return (typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id) === intent.id;
  }
  const web = event.type.startsWith("checkout.session.");
  if (!web && !event.type.startsWith("payment_intent.")) return false;
  const object = event.data.object as Stripe.Checkout.Session | Stripe.PaymentIntent;
  const m = object.metadata;
  if (!m) return false;
  if (web) {
    const target = (object as Stripe.Checkout.Session).success_url;
    if (!target) return false;
    const url = new URL(target);
    if (url.protocol === "https:" || url.protocol === "http:") {
      const configured = process.env.RELYDO_BASE_URL || process.env.NEXT_PUBLIC_APP_URL ||
        (process.env.VERCEL_PROJECT_PRODUCTION_URL ? "https://" + process.env.VERCEL_PROJECT_PRODUCTION_URL : "");
      const local = new URL(configured).origin;
      const production = (origin: string) => ["https://www.relydo.co", "https://relydo.co"].includes(origin);
      if (url.origin !== local && !(production(url.origin) && production(local))) return false;
    }
  }
  if (m.payment_type === "provider_verification" && web) {
    const { data, error } = await db.from("provider_screenings").select("stripe_session_id")
      .eq("id", m.screening_id).eq("provider_id", m.provider_id).maybeSingle();
    if (error) throw error;
    if (data && !data.stripe_session_id) throw new Error("Awaiting session");
    return data?.stripe_session_id === object.id;
  }
  if (m.payment_type === "change_order") {
    const { data, error } = await db.from("change_orders").select("stripe_checkout_session_id,stripe_payment_intent_id")
      .eq("id", m.change_order_id).eq("request_id", m.request_id)
      .eq("customer_id", m.customer_id).eq("provider_id", m.provider_id).maybeSingle();
    if (error) throw error;
    if (!data) return false;
    const ref = web ? data.stripe_checkout_session_id : data.stripe_payment_intent_id;
    if (!ref && !web && m.payment_flow !== "payment_sheet") return false;
    if (!ref) throw new Error("Awaiting payment reference");
    return ref === object.id;
  }
  if (m.payment_type !== "initial_job" && m.payment_type !== "replacement_job_additional") return false;
  if (!m.request_id || !m.customer_id || !m.offer_id || !m.professional_id) return false;
  const job = await db.from("service_requests").select("id").eq("id", m.request_id).eq("customer_id", m.customer_id).maybeSingle();
  if (job.error) throw job.error;
  if (!job.data) return false;
  const offer = await db.from("offers").select("id").eq("id", m.offer_id)
    .eq("request_id", m.request_id).eq("professional_id", m.professional_id).maybeSingle();
  if (offer.error) throw offer.error;
  return !!offer.data;
}

export async function POST(request: NextRequest) {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!webhookSecret) {
    return NextResponse.json(
      { error: "STRIPE_WEBHOOK_SECRET is not configured." },
      { status: 500 }
    );
  }

  const signature = request.headers.get("stripe-signature");

  if (!signature) {
    return NextResponse.json(
      { error: "Missing Stripe signature." },
      { status: 400 }
    );
  }

  let event: Stripe.Event;

  try {
    const rawBody = await request.text();
    event = stripe.webhooks.constructEvent(
      rawBody,
      signature,
      webhookSecret
    );
  } catch {
    return NextResponse.json(
      { error: "Invalid Stripe signature." },
      { status: 400 }
    );
  }

  try {
    if (!(await ownsEvent(event))) return NextResponse.json({ received: true, ignored: true });
  } catch {
    return NextResponse.json({ error: "Ownership unavailable; retry required." }, { status: 503 });
  }

  if (event.type === "charge.refunded" || event.type === "charge.dispute.created" || event.type === "charge.dispute.updated" || event.type === "charge.dispute.closed") {
    try {
      const chargeId = event.type === "charge.refunded" ? (event.data.object as Stripe.Charge).id :
        (() => { const charge = (event.data.object as Stripe.Dispute).charge; return typeof charge === "string" ? charge : charge.id; })();
      await invalidateScreeningPayment(stripe, chargeId, event.type === "charge.refunded" ? "refunded" : "disputed");
      return NextResponse.json({ received: true });
    } catch {
      return NextResponse.json({ error: "Screening payment invalidation requires retry" }, { status: 500 });
    }
  }

  if (["checkout.session.expired", "checkout.session.async_payment_failed", "payment_intent.payment_failed", "payment_intent.canceled"].includes(event.type)) {
    const object = event.data.object as Stripe.Checkout.Session | Stripe.PaymentIntent;
    const reservationId = object.metadata?.referral_credit_reservation_id;
    if (!reservationId) return NextResponse.json({ received: true, ignored: true });
    try {
      const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!, { auth: { persistSession: false } });
      const { data, error } = await db.from("referral_credit_checkouts").select("*").eq("id", reservationId).maybeSingle();
      if (error || !data) throw new Error("Reservation unavailable");
      const r = data as ReferralCheckout;
      const isSession = event.type.startsWith("checkout.");
      const reference = isSession ? r.stripe_session_id : r.stripe_payment_intent_id;
      if (reference && reference !== object.id) throw new Error("Reference mismatch");
      if (!reference && r.state === "reserved") {
        const cents = isSession ? (object as Stripe.Checkout.Session).amount_total : (object as Stripe.PaymentIntent).amount;
        validateBasePaymentSnapshot(object.metadata, cents, r);
        await attachReferralCheckout(db, r, isSession ? object.id : null, isSession ? null : object.id);
        if (isSession) r.stripe_session_id = object.id;
        else r.stripe_payment_intent_id = object.id;
      }
      // Payment failure is retryable in Stripe. Cancel it before returning the reserve.
      await returnReferralCheckout(db, stripe, r, true);
      return NextResponse.json({ received: true });
    } catch {
      return NextResponse.json({ error: "Credit return requires retry" }, { status: 500 });
    }
  }

  let basePaymentIntentId: string | null = null;

  // Mobile PaymentSheet does not emit checkout.session.completed.
  if (event.type === "payment_intent.succeeded") {
    const intent = event.data.object as Stripe.PaymentIntent;
    if (intent.metadata?.payment_type === "initial_job" &&
        intent.metadata?.payment_flow === "payment_sheet") {
      basePaymentIntentId = intent.id;
    } else if (intent.metadata?.payment_type !== "change_order") {
      return NextResponse.json({ received: true, ignored: true });
    }
    if (!basePaymentIntentId) {
      try {
        const result = await confirmChangeOrderPayment({ paymentIntentId: intent.id });
        return NextResponse.json({ received: true, processed: true, ...result });
      } catch (error) {
        console.error("Change Order webhook requires retry/reconciliation", intent.id, error);
        return NextResponse.json({ error: "Additional payment confirmation failed; retry required." }, { status: 500 });
      }
    }
  }

  if (
    !basePaymentIntentId &&
    event.type !== "checkout.session.completed" &&
    event.type !== "checkout.session.async_payment_succeeded"
  ) {
    return NextResponse.json({
      received: true,
      ignored: true,
    });
  }

  const session = event.data.object as Stripe.Checkout.Session;

  if (!basePaymentIntentId && session.payment_status !== "paid") {
    return NextResponse.json({
      received: true,
      pending: true,
    });
  }

  if (!basePaymentIntentId && session.metadata?.payment_type === "change_order") {
    // Existing job payments retain their own confirmation path.
    try {
      const result = await confirmChangeOrderPayment({ sessionId: session.id });
      return NextResponse.json({ received: true, processed: true, ...result });
    } catch (error) {
      console.error("Change Order webhook requires retry/reconciliation", session.id, error);
      return NextResponse.json({ error: "Additional payment confirmation failed; retry required." }, { status: 500 });
    }
  }

  const endpoint = "/api/checkout/verify-payment";
  if (!basePaymentIntentId && session.metadata?.payment_type === "provider_verification") {
    try {
      await confirmScreeningPayment(stripe, session.id);
      return NextResponse.json({ received: true, processed: true });
    } catch {
      return NextResponse.json({ error: "Verification payment requires reconciliation" }, { status: 500 });
    }
  }

  const configuredOrigin =
    process.env.RELYDO_BASE_URL ||
    process.env.NEXT_PUBLIC_APP_URL ||
    (process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
      : "");

  let baseUrl: string;
  try {
    const url = new URL(configuredOrigin);
    if (
      (url.protocol !== "https:" &&
        (process.env.NODE_ENV === "production" || url.protocol !== "http:")) ||
      url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash
    ) {
      throw new Error("Invalid application origin.");
    }
    baseUrl = url.origin;
  } catch {
    return NextResponse.json(
      { error: "Trusted application origin is not configured or invalid; Stripe should retry this webhook." },
      { status: 500 }
    );
  }

  let response: Response;
  try {
    response = await fetch(`${baseUrl}${endpoint}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-relydo-internal-stripe": webhookSecret,
      },
      // Reuse base confirmation, including its frozen snapshot validator and collision handling.
      body: JSON.stringify(basePaymentIntentId
        ? { paymentIntentId: basePaymentIntentId }
        : { sessionId: session.id }),
      cache: "no-store", redirect: "error",
    });
  } catch {
    return NextResponse.json({ error: "Payment finalization unavailable; Stripe should retry this webhook." }, { status: 500 });
  }

  let result: Record<string, unknown> = {};

  try {
    result = (await response.json()) as Record<string, unknown>;
  } catch {
    // Si el procesador devolvió una respuesta no JSON, dejamos
    // que Stripe reintente porque no podemos confirmar el resultado.
  }

  if (response.ok) {
    return NextResponse.json({
      received: true,
      processed: true,
    });
  }

  // Un 409 con reembolso confirmado es un resultado terminal válido:
  // no queremos que Stripe repita el webhook indefinidamente.
  if (response.status === 409 && result.refunded === true) {
    return NextResponse.json({
      received: true,
      processed: true,
      refunded: true,
    });
  }

  console.error(
    "Stripe webhook could not finalize RELYDO payment:",
    result
  );

  return NextResponse.json(
    {
      error:
        "Payment finalization failed; Stripe should retry this webhook.",
    },
    { status: 500 }
  );
}
