import { hasAdminPermission, isAdminRole } from "../../../lib/adminPermissions";
import { settleJobResolution, financialPlan, financialStripe, reserveJobResolution, readJobResolution, FinancialGuardError } from "../../../lib/jobFinancialGuard";
import { NextRequest, NextResponse } from "next/server";
import Stripe from "stripe";
import { createClient } from "@supabase/supabase-js";
import { sendRelydoNotification } from "../../../lib/serverNotifications";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SECRET_KEY!,
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  }
);

const settlement = financialStripe(stripe, supabaseAdmin, "customer_cancel");

function dinero(valor: unknown) {
  const numero = Number(valor);

  if (!Number.isFinite(numero)) {
    return NaN;
  }

  return Math.round((numero + Number.EPSILON) * 100) / 100;
}

function cents(valor: unknown) {
  const amount = dinero(valor);
  if (!Number.isFinite(amount)) return NaN;
  return Math.round(amount * 100);
}

type FundingSource = {
  id: string;
  payment_id: string | null;
  source_type: string;
  stripe_payment_intent_id: string;
  allocated_customer_amount: number | string;
  allocated_provider_amount: number | string;
  stripe_transfer_id: string | null;
  transferred_at: string | null;
  created_at?: string | null;
};

type FundingSourceRefund = {
  funding_source_id: string;
  stripe_payment_intent_id: string;
  stripe_refund_id: string;
  refunded_amount: number | string;
};

async function loadLiveFundingSources(paymentId: string, ownRefunds: OwnRefund[] = []) {
  const { data: sources, error: sourceError } = await supabaseAdmin
    .from("payment_reassignment_funding_sources")
    .select(`
      id,
      payment_id,
      source_type,
      stripe_payment_intent_id,
      allocated_customer_amount,
      allocated_provider_amount,
      stripe_transfer_id,
      transferred_at,
      created_at
    `)
    .eq("payment_id", paymentId)
    .is("transferred_at", null)
    .order("created_at", { ascending: true });

  if (sourceError) {
    throw new Error(
      `No pudimos consultar las fuentes de fondos del pago reasignado: ${sourceError.message}`
    );
  }

  const fundingSources = (sources || []) as FundingSource[];

  if (fundingSources.length === 0) {
    return {
      sources: [] as Array<
        FundingSource & {
          refundedAmount: number;
          liveCustomerAmount: number;
        }
      >,
      liveCustomerTotal: 0,
    };
  }

  const sourceIds = fundingSources.map((source) => source.id);

  const { data: refunds, error: refundsError } = await supabaseAdmin
    .from("payment_reassignment_source_refunds")
    .select(`
      funding_source_id,
      stripe_payment_intent_id,
      stripe_refund_id,
      refunded_amount
    `)
    .in("funding_source_id", sourceIds);

  if (refundsError) {
    throw new Error(
      `No pudimos consultar los reembolsos de las fuentes de fondos: ${refundsError.message}`
    );
  }

  const refundedBySource = new Map<string, number>();

  for (const refund of (refunds || []) as FundingSourceRefund[]) {
    // Remove only ledger projections proven to belong to this resolution's receipts.
    const own = ownRefunds.find(receipt => receipt.id === refund.stripe_refund_id);
    if (own) {
      if (own.source.fundingSourceId !== refund.funding_source_id || own.source.paymentIntentId !== refund.stripe_payment_intent_id || own.amount !== cents(refund.refunded_amount)) {
        throw new FinancialGuardError("El ledger de reembolsos no coincide con su comprobante.");
      }
      continue;
    }
    const current = refundedBySource.get(refund.funding_source_id) || 0;
    const amount = dinero(refund.refunded_amount);

    if (!Number.isFinite(amount) || amount < 0) {
      throw new Error(
        `La fuente ${refund.funding_source_id} tiene un reembolso registrado inválido.`
      );
    }

    refundedBySource.set(
      refund.funding_source_id,
      dinero(current + amount)
    );
  }

  const liveSources = fundingSources.map((source) => {
    const allocated = dinero(source.allocated_customer_amount);
    const refundedAmount = dinero(refundedBySource.get(source.id) || 0);

    if (
      !Number.isFinite(allocated) ||
      allocated < 0 ||
      !Number.isFinite(refundedAmount) ||
      refundedAmount < 0 ||
      refundedAmount > allocated
    ) {
      throw new Error(
        `La fuente de fondos ${source.id} tiene importes inconsistentes.`
      );
    }

    return {
      ...source,
      refundedAmount,
      liveCustomerAmount: dinero(
        Math.max(0, allocated - refundedAmount)
      ),
    };
  });

  const liveCustomerTotal = dinero(
    liveSources.reduce(
      (total, source) => total + source.liveCustomerAmount,
      0
    )
  );

  return {
    sources: liveSources,
    liveCustomerTotal,
  };
}

type OwnRefund = { id: string; amount: number; source: { paymentId: string | null; paymentIntentId: string | null; fundingSourceId: string | null } };
type PlanSources = Parameters<typeof financialPlan>[1];
type LiveSource = FundingSource & { refundedAmount: number; liveCustomerAmount: number };

/** Allocate refunds newest first, then compensation oldest first from retained funds. */
async function cancellationSources({ requestId, paymentId, sources, refundAmount, awardAmount = 0,
  providerId = "", destination = "", currency = "usd", stage, reason, penaltyPercent = 0, providerPercent = 0,
}: { requestId: string; paymentId: string; sources: LiveSource[]; refundAmount: number; awardAmount?: number;
  providerId?: string; destination?: string; currency?: string; stage: string; reason: string; penaltyPercent?: number; providerPercent?: number }) {
  let refundRemaining = cents(refundAmount), awardRemaining = cents(awardAmount);
  if (!Number.isSafeInteger(refundRemaining) || refundRemaining < 0 || !Number.isSafeInteger(awardRemaining) || awardRemaining < 0) {
    throw new FinancialGuardError("Los importes de cancelación no son válidos.");
  }
  const chronological = [...sources].sort((a, b) => {
    const time = (value: LiveSource) => value.created_at ? Date.parse(value.created_at) : 0;
    return time(a) - time(b) || a.id.localeCompare(b.id);
  });
  const allocations = new Map<string, { refund: number; retained: number }>();
  for (const source of [...chronological].reverse()) {
    const live = cents(source.liveCustomerAmount);
    if (!Number.isSafeInteger(live) || live < 0) throw new FinancialGuardError("La fuente tiene un saldo inválido.");
    const refund = Math.min(refundRemaining, live);
    allocations.set(source.id, { refund, retained: live - refund });
    refundRemaining -= refund;
  }
  if (refundRemaining) throw new FinancialGuardError("Las fuentes no cubren el reembolso.");
  const result: PlanSources = [];
  for (const source of chronological) {
    const allocation = allocations.get(source.id)!;
    const award = Math.min(awardRemaining, allocation.retained);
    awardRemaining -= award;
    if (!award && !allocation.refund) continue;
    const metadata = { request_id: requestId, payment_id: paymentId, funding_source_id: source.id, cancellation_stage: stage };
    const intent = await stripe.paymentIntents.retrieve(source.stripe_payment_intent_id);
    const charge = typeof intent.latest_charge === "string" ? intent.latest_charge : intent.latest_charge?.id;
    result.push({ key: `funding:${source.id}`, paymentIntentId: source.stripe_payment_intent_id,
      transfer: award ? { amount: award, currency: currency.toLowerCase(), destination, source_transaction: charge,
        transfer_group: `relydo_request_${requestId}`, metadata: { ...metadata, professional_id: providerId,
          cancellation_penalty_percent: penaltyPercent.toFixed(2), cancellation_provider_percent: providerPercent.toFixed(2),
          cancellation_provider_amount: (award / 100).toFixed(2), payment_type: "customer_cancellation_reassignment" } } : null,
      refund: allocation.refund ? { payment_intent: source.stripe_payment_intent_id, amount: allocation.refund, reason: "requested_by_customer",
        metadata: { ...metadata, cancellation_reason: reason, customer_refund_amount: (allocation.refund / 100).toFixed(2),
          payment_type: "customer_cancellation_reassignment_refund" } } : null,
    });
  }
  if (awardRemaining) throw new FinancialGuardError("Las fuentes no cubren la compensación.");
  return result;
}

type FullRefund = { actor: string; cause: string; reason: string; payment: string; checkout: string;
  cash: {intent:string;charge:string;received:number}[];
  prior: { intent:string; charge: string; id: string; amount: number }[] };
async function restoreCredit(requestId: string, decision: Record<string, unknown>, checkOnly: boolean) {
  const { data, error } = await supabaseAdmin.rpc("restore_cancelled_referral_credit", {
    p_request_id: requestId, p_decision: decision, p_check_only: checkOnly,
  });
  if (error || data !== true) throw new FinancialGuardError(checkOnly
    ? "No se puede garantizar la restitución del crédito. Cancelación detenida."
    : "Restitución pendiente de conciliación. No repitas el pago.");
}

async function executeCancellationPlan(requestId: string, sources: PlanSources, baselineRefundedAmount?: number, fullRefund?: FullRefund, cancellation36?: Record<string, unknown>) {
  const plan = await financialPlan(stripe, sources);
  const decision = baselineRefundedAmount === undefined ? { plan } : { plan, baselineRefundedAmount };
  if (cancellation36) {
    // Refuse to move funds on a database without the deferred settlement contract.
    const { data, error } = await supabaseAdmin.rpc("due_cancelled_compensations", { p_id: requestId });
    if (error || !Array.isArray(data) || data.length) throw new FinancialGuardError("Revisa la reserva de la compensacion.");
    Object.assign(decision, { cancellation36 });
  }
  if (fullRefund) {
    Object.assign(decision, { fullRefund });
    await restoreCredit(requestId, decision, true);
  }
  await reserveJobResolution(supabaseAdmin, requestId, "customer_cancel", decision, stripe);
  const executor = fullRefund ? financialStripe(stripe, supabaseAdmin, "customer_cancel", fullRefund.prior) : settlement;
  const transfers: string[] = [], refunds: string[] = [];
  // Preserve legacy order on retries. New transfers belong to the release worker.
  for (const entry of [...plan.filter(e => e.kind === "transfer"), ...plan.filter(e => e.kind === "refund")]) {
    if (cancellation36 && entry.kind === "transfer") continue;
    const receipt = entry.kind === "transfer"
      ? await settlement.transfer(entry.params as Stripe.TransferCreateParams)
      : await executor.refund(entry.params as Stripe.RefundCreateParams);
    (entry.kind === "transfer" ? transfers : refunds).push(receipt.id);
    if (entry.kind === "refund" && entry.source.fundingSourceId) {
      const { error } = await supabaseAdmin.from("payment_reassignment_source_refunds").upsert({
        funding_source_id: entry.source.fundingSourceId, stripe_payment_intent_id: entry.source.paymentIntentId,
        stripe_refund_id: receipt.id, refunded_amount: receipt.amount / 100, refund_reason: "customer_cancellation",
      }, { onConflict: "stripe_refund_id" });
      if (error) throw new FinancialGuardError("Stripe confirmó el reembolso, pero falta registrar su ledger. Reintenta la misma cancelación.");
    }
  }
  if (fullRefund) await restoreCredit(requestId, decision, false);
  return { transfers, refunds };
}

async function cancellationTerms(reservationId: string | null, requestId: string, customerId: string) {
  let query = supabaseAdmin.from("referral_credit_checkouts").select("id,snapshot")
    .eq("request_id", requestId).eq("customer_id", customerId).eq("state", "consumed");
  if (reservationId) query = query.eq("id", reservationId);
  const { data, error } = await query.maybeSingle();
  if (error || (reservationId && !data) || (data && !data.snapshot)) {
    throw new FinancialGuardError("No se pudo acreditar la política de cancelación.");
  }
  const snapshot = data?.snapshot;
  if (!snapshot || snapshot.cancel_policy === undefined) return null;
  if (snapshot.cancel_policy !== "v2") throw new FinancialGuardError("Política desconocida.");
  function bp(raw: unknown) {
    if (typeof raw !== "string" || !/^\d{1,5}$/.test(raw) || Number(raw) > 10000) {
      throw new FinancialGuardError("Porcentaje de cancelación inválido.");
    }
    return Number(raw);
  }
  return { travel: bp(snapshot.cancel_travel_bp), arrived: bp(snapshot.cancel_arrived_bp), pro: bp(snapshot.cancel_pro_bp) };
}

export async function POST(request: NextRequest) {
  try {
    // ======================================================
    // 1. VERIFICAR SESIÓN DEL CLIENTE
    // ======================================================

    const authorization =
      request.headers.get("authorization");

    if (!authorization?.startsWith("Bearer ")) {
      return NextResponse.json(
        {
          error: "No estás autenticado.",
        },
        { status: 401 }
      );
    }

    const accessToken = authorization
      .replace("Bearer ", "")
      .trim();

    const {
      data: { user },
      error: userError,
    } = await supabaseAdmin.auth.getUser(accessToken);

    if (userError || !user) {
      return NextResponse.json(
        {
          error: "No pudimos verificar tu sesión.",
        },
        { status: 401 }
      );
    }

    // Cliente autenticado para ejecutar el RPC cancel_job
    // conservando auth.uid().
    const supabaseUser = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
      {
        global: {
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        },
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      }
    );

    // ======================================================
    // 2. DATOS DE LA CANCELACIÓN
    // ======================================================

    const body = await request.json();

    const requestId = String(body.requestId || "").trim();
    const reason = String(body.reason || "").trim();

    if (!requestId) {
      return NextResponse.json(
        {
          error: "Falta el ID de la solicitud.",
        },
        { status: 400 }
      );
    }

    const preview = body.preview === true;
    if (!preview && !reason) {
      return NextResponse.json(
        {
          error: "Debes indicar el motivo de la cancelación.",
        },
        { status: 400 }
      );
    }

    // ======================================================
    // 3. BUSCAR EL TRABAJO REAL
    // ======================================================

    const { data: serviceRequest, error: requestError } =
      await supabaseAdmin
        .from("service_requests")
        .select(`
          id,
          title,
          customer_id,
          status,
          job_stage,
          preferred_provider_id,
          cancellation_reason,
          cancelled_at
        `)
        .eq("id", requestId)
        .maybeSingle();

    if (requestError) {
      return NextResponse.json(
        {
          error: "No pudimos consultar la solicitud.",
        },
        { status: 500 }
      );
    }

    if (!serviceRequest) {
      return NextResponse.json(
        {
          error: "No encontramos esta solicitud.",
        },
        { status: 404 }
      );
    }

    const admin = body.responsibility === "relydo";
    const customerId = serviceRequest.customer_id;
    if (admin) {
      const { data: actor, error } = await supabaseAdmin.from("profiles").select("role,admin_role").eq("id",user.id).maybeSingle();
      if (error || actor?.role !== "admin" || !isAdminRole(actor.admin_role) ||
          !hasAdminPermission(actor.admin_role,"orders") || !hasAdminPermission(actor.admin_role,"finance")) {
        return NextResponse.json({error:"Se requiere autoridad financiera y de órdenes."},{status:403});
      }
      if (!reason || reason.length > 500) throw new FinancialGuardError("Indica un motivo de hasta 500 caracteres.");
    } else if (customerId !== user.id) {
      return NextResponse.json(
        {
          error:
            "No tienes permiso para cancelar esta solicitud.",
        },
        { status: 403 }
      );
    }

    if (serviceRequest.status === "in_progress" && serviceRequest.job_stage === "working") {
      throw new FinancialGuardError("El trabajo ya fue iniciado. Debe gestionarse mediante un reclamo.");
    }
    // The browser cannot select the responsible party or supply amounts.
    const quote = (details: Record<string, unknown>, requireConfirmation: boolean) => {
      const summary = { requestId, stage: serviceRequest.job_stage || serviceRequest.status, ...details };
      if (preview) return NextResponse.json({ summary });
      if ((requireConfirmation || body.summary !== undefined) &&
          JSON.stringify(body.summary) !== JSON.stringify(summary)) {
        throw new FinancialGuardError("Las condiciones cambiaron. Revisa de nuevo la cancelación.");
      }
      return null;
    };
    const previousResolution = await readJobResolution(supabaseAdmin, requestId, "customer_cancel");
    let ownRefunds: OwnRefund[] = [];
    const saved = previousResolution?.decision?.fullRefund as FullRefund | undefined;
    if (previousResolution && (admin !== (saved?.cause === "relydo") ||
        (saved && (saved.actor !== user.id || ((!preview || admin) && saved.reason !== reason))))) {
      throw new FinancialGuardError("La resolución reservada pertenece a otra decisión.");
    }
    if (saved && preview && serviceRequest.status !== "cancelled") {
      // Only the same verified decision may resume after an interrupted settlement.
      const plan = previousResolution?.decision?.plan;
      if (!Array.isArray(plan)) throw new FinancialGuardError("Resolución incompleta.");
      const refund = plan.reduce((sum: number, e: {params:{amount:number}})=>sum+e.params.amount,0)/100;
      const {data:r,error} = await supabaseAdmin.from("referral_credit_checkouts").select("amount_cents")
        .eq("id",saved.checkout).eq("request_id",requestId).eq("customer_id",customerId).maybeSingle();
      if(error || !r) throw new FinancialGuardError("Crédito sin verificar.");
      const resumed = quote({kind:admin?"relydo":"provider_release",paymentId:saved.payment,...(admin?{reason}:{}),
        refund,retained:0,credit:Number(r.amount_cents)/100},true);
      if (resumed) return resumed;
    }
    if (preview && (previousResolution || serviceRequest.status === "cancelled")) {
      throw new FinancialGuardError("Ya existe una resolución. Comprueba su estado antes de continuar.");
    }
    if (previousResolution) {
      // This only recovers receipts; it cannot create or replace a legacy plan.
      await reserveJobResolution(supabaseAdmin, requestId, "customer_cancel", previousResolution.decision, stripe);
      const recovered = await readJobResolution(supabaseAdmin, requestId, "customer_cancel");
      ownRefunds = (recovered?.receipts || []).filter((receipt: { kind: string }) => receipt.kind === "refund");
    }
    const baselineRefunded = (current: unknown, paymentId: string) => {
      const amount = dinero(current || 0);
      const baseline = previousResolution?.decision?.baselineRefundedAmount;
      if (baseline === undefined) return amount;
      const own = ownRefunds.filter(receipt => receipt.source.paymentId === paymentId && !receipt.source.fundingSourceId)
        .reduce((sum, receipt) => sum + receipt.amount, 0);
      if (cents(amount) !== cents(baseline) && cents(amount) !== cents(baseline) + own) {
        throw new FinancialGuardError("El reembolso registrado cambió fuera de esta cancelación. Requiere conciliación.");
      }
      return Number(baseline);
    };

   if (serviceRequest.status === "cancelled") {
  if (!previousResolution) throw new FinancialGuardError("La cancelación histórica requiere conciliación explícita.");
  const held = previousResolution.decision?.cancellation36;
  if (held) {
    if (held.professional === 0 && previousResolution.state !== "settled")
      await settleJobResolution(supabaseAdmin, requestId, "customer_cancel");
    return NextResponse.json({ success: true, alreadyCancelled: true, requestId,
      customerRefundAmount: held.refund, providerAwardAmount: held.professional,
      relydoCancellationAmount: held.platform,
      compensationPending: held.professional > 0 && previousResolution.state !== "settled" });
  }
  const { data: settled, error: settleError } = await supabaseAdmin.rpc("settle_job_financial_resolution", {
    p_request_id: requestId, p_owner: "customer_cancel",
  });
  if (settleError || !settled?.settled) throw new FinancialGuardError("La cancelación conserva pasos pendientes de conciliación.");
  if (saved) {
    await restoreCredit(requestId, previousResolution.decision, false);
    return NextResponse.json({ success: true, alreadyCancelled: true, requestId });
  }
  const now = new Date().toISOString();

  const { error: recoveryReassignmentError } =
    await supabaseAdmin
      .from("payment_reassignments")
      .update({
        status: "cancelled",
        updated_at: now,
      })
      .eq("request_id", requestId)
      .in("status", [
        "available",
        "pending_replacement",
        "applied",
      ]);

  if (recoveryReassignmentError) {
    return NextResponse.json(
      {
        error:
          "El trabajo ya estaba cancelado, pero RELYDO no pudo terminar de cerrar la reasignación financiera. No repitas manualmente la operación.",
        requestCancelled: true,
      },
      { status: 500 }
    );
  }

  return NextResponse.json({
    success: true,
    alreadyCancelled: true,
    requestId,
    customerRefundAmount: 0,
    providerAwardAmount: 0,
    relydoCancellationAmount: 0,
  });
}

    if (
      serviceRequest.status !== "open" &&
      serviceRequest.status !== "in_progress"
    ) {
      return NextResponse.json(
        {
          error:
            "Esta solicitud ya no puede cancelarse automáticamente.",
        },
        { status: 409 }
      );
    }

    // ======================================================
    // 4. SOLICITUD ABIERTA
    //
    // Antes: open significaba automáticamente "sin pago".
    // Ahora puede existir crédito retenido porque uno o varios Pros
    // liberaron el trabajo.
    //
    // Only an active reassignment proves provider release. Return all remaining
    // cash for new contracts. Historical bookings retain their accepted fee.
    // ======================================================

    if (serviceRequest.status === "open" || admin) {
      const {
        data: activeReassignment,
        error: activeReassignmentError,
      } = await supabaseAdmin
        .from("payment_reassignments")
        .select(`
          id,
          status,
          original_payment_id,
          available_credit
        `)
        .eq("request_id", requestId)
        .in("status", ["available", "pending_replacement"])
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (activeReassignmentError) {
        return NextResponse.json(
          {
            error:
              "No pudimos comprobar si existen fondos retenidos para esta solicitud.",
          },
          { status: 500 }
        );
      }

      // OPEN REALMENTE SIN DINERO
      if (!activeReassignment && !admin) {
        const { data: payments, error } = await supabaseAdmin.from("payments")
          .select("id").eq("request_id", requestId).limit(1);
        if (error || payments?.length) {
          throw new FinancialGuardError("El trabajo abierto tiene un pago sin crédito de reasignación verificable. Requiere conciliación explícita.");
        }
        const response = quote({ kind: "unpaid", refund: 0 }, false);
        if (response) return response;
        await executeCancellationPlan(requestId, []);
        const { error: cancelError } =
          await supabaseUser.rpc("cancel_job", {
            p_request_id: requestId,
            p_reason: reason,
          });

        if (cancelError) {
          return NextResponse.json(
            {
              error:
                "No se pudo cancelar la solicitud.",
            },
            { status: 500 }
          );
        }

        await settleJobResolution(supabaseAdmin, requestId, "customer_cancel");
        return NextResponse.json({
          success: true,
          requestId,
          cancellationStage: "open",
          penaltyPercent: 0,
          penaltyAmount: 0,
          providerAwardAmount: 0,
          relydoCancellationAmount: 0,
          customerRefundAmount: 0,
        });
      }

      let paymentId = activeReassignment?.original_payment_id;
      if (admin && serviceRequest.status === "in_progress") {
        if (activeReassignment) throw new FinancialGuardError("Reasignación sin concluir.");
        const {data, error} = await supabaseAdmin.from("payments").select("id")
          .eq("request_id",requestId).eq("customer_id",customerId).eq("provider_id",serviceRequest.preferred_provider_id)
          .not("paid_at","is",null).order("created_at",{ascending:false}).limit(1).maybeSingle();
        if (error || !data) throw new FinancialGuardError("Pago no acreditado.");
        paymentId = data.id;
      }
      if (!paymentId) throw new FinancialGuardError("No hay fondos verificables para esta decisión.");
      const {
        data: originalPayment,
        error: originalPaymentError,
      } = await supabaseAdmin
        .from("payments")
        .select(`
          id,
          request_id,
          customer_id,
          provider_id,
          customer_total_amount,
          customer_charge_amount,
          refunded_amount,
          currency,
          status,
          payment_provider,
          provider_payment_id
        `)
        .eq("id", paymentId).eq("request_id",requestId)
        .maybeSingle();

      if (originalPaymentError || !originalPayment) {
        return NextResponse.json(
          {
            error:
              "Existe crédito retenido, pero no pudimos localizar su pago de origen.",
          },
          { status: 500 }
        );
      }

      if (originalPayment.customer_id !== customerId) {
        return NextResponse.json(
          {
            error:
              "El pago retenido no pertenece a este cliente.",
          },
          { status: 409 }
        );
      }

      if (originalPayment.payment_provider !== "stripe") {
        return NextResponse.json(
          {
            error:
              "El crédito retenido no pertenece a Stripe.",
          },
          { status: 400 }
        );
      }

      const {
        sources: liveSources,
        liveCustomerTotal,
      } = await loadLiveFundingSources(originalPayment.id, ownRefunds);

      let customerRefundAmount = 0;
      let stripeRefundIds: string[] = [];

      // Load the original paid contract even if the most recent provider changed.
      const {
        data: originalEconomicPayment,
        error: originalEconomicPaymentError,
      } = await supabaseAdmin
        .from("payments")
        .select(`
          id,
          referral_credit_reservation_id,
          referral_credit_applied,
          job_amount,
          customer_fee_amount,
          customer_total_amount
        `)
        .eq("request_id", requestId)
        .eq("customer_id", customerId)
        .not("paid_at", "is", null)
        .order("created_at", { ascending: true })
        .limit(1)
        .maybeSingle();

      if (
        originalEconomicPaymentError ||
        !originalEconomicPayment
      ) {
        return NextResponse.json(
          {
            error:
              "No pudimos localizar el pago original para calcular el service fee no reembolsable.",
          },
          { status: 500 }
        );
      }

      const originalJobAmount = dinero(
        originalEconomicPayment.job_amount
      );

      const originalEconomicTotal = dinero(
        originalEconomicPayment.customer_total_amount
      );

      const checkout = originalEconomicPayment.referral_credit_reservation_id;
      const terms = await cancellationTerms(checkout, requestId, customerId);
      if (admin && !terms) throw new FinancialGuardError("Contrato histórico. Se conservan sus condiciones originales.");
      const restoreCheckout = terms && Number(originalEconomicPayment.referral_credit_applied)>0;
      const full: FullRefund | undefined = terms ? {actor:user.id,cause:admin?"relydo":"provider",
        reason, payment:originalPayment.id,checkout,cash:[],prior:[]} : undefined;
      if (full && (!checkout || reason.length>500)) throw new FinancialGuardError("Falta contrato o motivo válido.");
      const originalServiceFeeAmount = terms ? 0 : dinero(
        originalEconomicPayment.customer_fee_amount ??
          Math.max(
            0,
            originalEconomicTotal - originalJobAmount
          )
      );

      if (
        !Number.isFinite(originalJobAmount) ||
        originalJobAmount < 0 ||
        !Number.isFinite(originalEconomicTotal) ||
        originalEconomicTotal < 0 ||
        !Number.isFinite(originalServiceFeeAmount) ||
        originalServiceFeeAmount < 0 ||
        originalServiceFeeAmount > originalEconomicTotal
      ) {
        return NextResponse.json(
          {
            error:
              "Los importes económicos originales no son válidos.",
          },
          { status: 409 }
        );
      }

      const refundPreview = (refund: number) => {
        if (!Number.isFinite(refund) || refund < 0) throw new FinancialGuardError("Saldo no verificable.");
        return quote({ kind: admin ? "relydo" : "provider_release", paymentId: originalPayment.id,
          ...(admin ? {reason} : {}),
          refund, retained: originalServiceFeeAmount,
          credit: restoreCheckout ? Number(originalEconomicPayment.referral_credit_applied) : 0 }, !!terms);
      };
      if (full) {
        // Reconcile each physical charge. A prior refund must exist both in Stripe and in the ledger.
        const cash = cents(originalPayment.customer_charge_amount ?? originalPayment.customer_total_amount);
        const parts = liveSources.length ? liveSources.map(s=>({ intent:s.stripe_payment_intent_id,
          allocated:cents(s.allocated_customer_amount), prior:cents(s.refundedAmount) }))
          : [{ intent:originalPayment.provider_payment_id, allocated:cash, prior:cents(originalPayment.refunded_amount) }];
        let due = 0;
        const seen = new Set<string>();
        for (const part of parts) {
          if (!part.intent) throw new FinancialGuardError("Falta origen del pago.");
          const intent = await stripe.paymentIntents.retrieve(part.intent);
          const charge = typeof intent.latest_charge === "string" ? intent.latest_charge : intent.latest_charge?.id;
          if (!charge || seen.has(charge) || !Number.isSafeInteger(intent.amount_received) || intent.status !== "succeeded" || intent.currency !== "usd" || intent.livemode !== false)
            throw new FinancialGuardError("Pago de prueba sin acreditar.");
          seen.add(charge);
          const list = await stripe.refunds.list({charge,limit:100});
          if (list.has_more) throw new FinancialGuardError("Historial incompleto.");
          let refunded = 0;
          for (const item of list.data) {
            if (!Number.isSafeInteger(item.amount) || item.amount<=0 || item.status !== "succeeded" || item.currency !== "usd" || item.charge !== charge)
              throw new FinancialGuardError("Devolución sin confirmar.");
            if (ownRefunds.some(x=>x.id===item.id)) continue;
            full.prior.push({intent:part.intent,charge,id:item.id,amount:item.amount});
            refunded += item.amount;
          }
          if (part.allocated-part.prior !== intent.amount_received-refunded || part.allocated<part.prior)
            throw new FinancialGuardError("El saldo de Stripe y el saldo asignado no coinciden.");
          full.cash.push({intent:part.intent,charge,received:intent.amount_received});
          due += part.allocated-part.prior;
        }
        full.cash.sort((a,b)=>a.intent.localeCompare(b.intent));
        full.prior.sort((a,b)=>a.id.localeCompare(b.id));
        const response = refundPreview(due/100);
        if (response) return response;
        const stage = admin ? "relydo" : "open_after_provider_release";
        const sources: PlanSources = liveSources.length ? await cancellationSources({requestId,paymentId,sources:liveSources,
          refundAmount:due/100,stage,reason}) : due ? [{key:"payment:"+paymentId,paymentIntentId:parts[0].intent,
          refund:{payment_intent:parts[0].intent,amount:due,...(admin ? {} : {reason:"requested_by_customer" as const}),
          metadata:{request_id:requestId,payment_id:paymentId,cancellation_stage:stage}}}] : [];
        const result=await executeCancellationPlan(requestId,sources,undefined,full);
        return NextResponse.json({success:true,requestId,cancellationStage:stage,customerRefundAmount:due/100,
          providerAwardAmount:0,relydoCancellationAmount:0,penaltyAmount:0,penaltyPercent:0,
          stripeRefundIds:result.refunds,stripeRefundId:result.refunds[0]||null});
      }
      if (liveSources.length > 0) {
        customerRefundAmount = dinero(
          Math.max(
            0,
            liveCustomerTotal - originalServiceFeeAmount
          )
        );

        const response = refundPreview(customerRefundAmount);
        if (response) return response;
        const sources = await cancellationSources({ requestId, paymentId: originalPayment.id, sources: liveSources,
          refundAmount: customerRefundAmount, stage: "open_after_provider_release", reason });
        stripeRefundIds = (await executeCancellationPlan(requestId, sources)).refunds;
      } else {
        if (!originalPayment.provider_payment_id) {
          return NextResponse.json(
            {
              error:
                "Existe crédito retenido, pero no encontramos sus fuentes físicas de Stripe.",
            },
            { status: 409 }
          );
        }

        const paymentTotal = dinero(
          (originalPayment.customer_charge_amount ?? originalPayment.customer_total_amount)
        );
        const alreadyRefunded = baselineRefunded(originalPayment.refunded_amount, originalPayment.id);

        if (
          !Number.isFinite(paymentTotal) ||
          paymentTotal < 0 ||
          !Number.isFinite(alreadyRefunded) ||
          alreadyRefunded < 0 ||
          alreadyRefunded > paymentTotal
        ) {
          return NextResponse.json(
            {
              error:
                "Los importes del pago retenido no son válidos.",
            },
            { status: 409 }
          );
        }

        customerRefundAmount = dinero(
          Math.max(
            0,
            paymentTotal -
              alreadyRefunded -
              originalServiceFeeAmount
          )
        );

        const response = refundPreview(customerRefundAmount);
        if (response) return response;
        const sources: PlanSources = customerRefundAmount > 0 ? [{ key: `payment:${originalPayment.id}`,
          paymentIntentId: originalPayment.provider_payment_id, refund: {
            payment_intent: originalPayment.provider_payment_id, amount: cents(customerRefundAmount), reason: "requested_by_customer",
            metadata: { request_id: requestId, payment_id: String(originalPayment.id), cancellation_stage: "open_after_provider_release",
              cancellation_reason: reason, customer_refund_amount: customerRefundAmount.toFixed(2), payment_type: "customer_cancellation_open_credit_refund" },
          } }] : [];
        stripeRefundIds = (await executeCancellationPlan(requestId, sources, alreadyRefunded)).refunds;

        const now = new Date().toISOString();

        const { error: updateOriginalPaymentError } =
          await supabaseAdmin
            .from("payments")
            .update({
              refunded_amount: dinero(
                alreadyRefunded +
                  customerRefundAmount
              ),
              status:
                dinero(
                  alreadyRefunded +
                    customerRefundAmount
                ) >= paymentTotal
                  ? "refunded"
                  : "partially_refunded",
              cancellation_stage:
                "open_after_provider_release",
              cancellation_penalty_percent: 0,
              cancellation_penalty_amount: 0,
              cancellation_provider_amount: 0,
              cancellation_platform_amount:
                originalServiceFeeAmount,
              cancellation_processed_at: now,
              updated_at: now,
            })
            .eq("id", originalPayment.id);

        if (updateOriginalPaymentError) {
          return NextResponse.json(
            {
              error:
                "Stripe procesó el reembolso, pero RELYDO no pudo actualizar el pago de origen. No repitas manualmente la operación.",
              stripeRefundIds,
            },
            { status: 500 }
          );
        }
      }

      const { error: cancelError } =
        await supabaseUser.rpc("cancel_job", {
          p_request_id: requestId,
          p_reason: reason,
        });

      if (cancelError) {
        return NextResponse.json(
          {
            error:
              "Stripe procesó el reembolso, pero RELYDO no pudo marcar la solicitud como cancelada. El reembolso está protegido contra duplicados; revisa el estado antes de reintentar.",
            stripeRefundIds,
          },
          { status: 500 }
        );
      }

      const now = new Date().toISOString();

      const { error: closeReassignmentError } =
        await supabaseAdmin
          .from("payment_reassignments")
          .update({
            status: "cancelled",
            updated_at: now,
          })
          .eq("id", activeReassignment!.id);

      if (closeReassignmentError) {
        return NextResponse.json(
          {
            error:
              "La solicitud y el reembolso ya se procesaron, pero RELYDO no pudo cerrar la reasignación. No repitas manualmente la operación.",
            requestCancelled: true,
            stripeRefundIds,
          },
          { status: 500 }
        );
      }

      // Reflejamos también el resultado económico en el payment lógico
      // que originó la reasignación cuando el crédito era heredado.
      if (liveSources.length > 0) {
        const previousRefunded = dinero(
          originalPayment.refunded_amount || 0
        );

        const { error: updateInheritedPaymentError } =
          await supabaseAdmin
            .from("payments")
            .update({
              refunded_amount: dinero(
                previousRefunded +
                  customerRefundAmount
              ),
              status:
                dinero(
                  previousRefunded +
                    customerRefundAmount
                ) >=
                dinero(
                  (originalPayment.customer_charge_amount ?? originalPayment.customer_total_amount)
                )
                  ? "refunded"
                  : "partially_refunded",
              cancellation_stage:
                "open_after_provider_release",
              cancellation_penalty_percent: 0,
              cancellation_penalty_amount: 0,
              cancellation_provider_amount: 0,
              cancellation_platform_amount:
                originalServiceFeeAmount,
              cancellation_processed_at: now,
              updated_at: now,
            })
            .eq("id", originalPayment.id);

        if (updateInheritedPaymentError) {
          return NextResponse.json(
            {
              error:
                "La solicitud y Stripe ya quedaron resueltos, pero RELYDO no pudo actualizar el pago lógico. No repitas manualmente la operación.",
              requestCancelled: true,
              stripeRefundIds,
            },
            { status: 500 }
          );
        }
      }

      await settleJobResolution(supabaseAdmin, requestId, "customer_cancel");
      return NextResponse.json({
        success: true,
        requestId,
        cancellationStage:
          "open_after_provider_release",
        penaltyPercent: 0,
        penaltyAmount: 0,
        providerAwardAmount: 0,
        relydoCancellationAmount:
          originalServiceFeeAmount,
        customerRefundAmount,
        stripeRefundId:
          stripeRefundIds[0] || null,
        stripeRefundIds,
      });
    }

    // ======================================================
    // 5. CONFIGURACIÓN ACTIVA DE CANCELACIONES
    // ======================================================

    const { data: settings, error: settingsError } =
      await supabaseAdmin
        .from("payment_settings")
        .select(`
          id,
          customer_cancel_on_the_way_percent,
          customer_cancel_arrived_percent,
          cancellation_provider_percent,
          currency,
          active
        `)
        .eq("active", true)
        .order("created_at", {
          ascending: false,
        })
        .limit(1)
        .maybeSingle();

    if (settingsError || !settings) {
      return NextResponse.json(
        {
          error: settingsError
            ? "No pudimos cargar la configuración de cancelaciones."
            : "No existe una configuración activa de cancelaciones.",
        },
        { status: 500 }
      );
    }

    // Rates come from the original acceptance, not the current mutable settings.

    // ======================================================
    // 6. BUSCAR EL PAGO REAL
    // ======================================================

    const { data: payment, error: paymentError } =
      await supabaseAdmin
        .from("payments")
        .select(`
          id,
          request_id,
          offer_id,
          customer_id,
          provider_id,
          referral_credit_reservation_id,
          job_amount,
          customer_fee_amount,
          customer_total_amount,
          customer_charge_amount,
          refunded_amount,
          currency,
          status,
          payment_provider,
          provider_payment_id
        `)
        .eq("request_id", requestId)
        .eq("customer_id", user.id)
        .eq(
          "provider_id",
          serviceRequest.preferred_provider_id
        )
        .order("updated_at", {
          ascending: false,
        })
        .limit(1)
        .maybeSingle();

    if (paymentError) {
      return NextResponse.json(
        {
          error:
            "No pudimos consultar el pago.",
        },
        { status: 500 }
      );
    }

    if (!payment) {
      return NextResponse.json(
        {
          error:
            "No encontramos el pago de este trabajo. No se realizará ninguna cancelación económica.",
        },
        { status: 404 }
      );
    }

    if (
      payment.provider_id !==
      serviceRequest.preferred_provider_id
    ) {
      return NextResponse.json(
        {
          error:
            "El pago no coincide con el profesional asignado al trabajo.",
        },
        { status: 409 }
      );
    }

    if (payment.payment_provider !== "stripe") {
      return NextResponse.json(
        {
          error:
            "Este pago no pertenece a Stripe.",
        },
        { status: 400 }
      );
    }

    // Detectar si el pago actual fue creado por una reasignación.
    const {
      data: paymentReassignment,
      error: paymentReassignmentError,
    } = await supabaseAdmin
      .from("payment_reassignments")
      .select(`
        id,
        status,
        replacement_payment_id
      `)
      .eq("replacement_payment_id", payment.id)
      .in("status", ["applied", "cancelled"])
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (paymentReassignmentError) {
      return NextResponse.json(
        {
          error:
            "No pudimos comprobar si este pago pertenece a una reasignación.",
        },
        { status: 500 }
      );
    }

    const esPagoReasignado =
      Boolean(paymentReassignment);

    const {
      sources: reassignmentSources,
      liveCustomerTotal:
        reassignmentLiveCustomerTotal,
    } = esPagoReasignado
      ? await loadLiveFundingSources(payment.id, ownRefunds)
      : {
          sources: [],
          liveCustomerTotal: 0,
        };

    if (
      esPagoReasignado &&
      reassignmentSources.length === 0
    ) {
      return NextResponse.json(
        {
          error:
            "El pago reasignado no tiene registradas sus fuentes físicas de fondos.",
        },
        { status: 409 }
      );
    }

    if (
      !esPagoReasignado &&
      !payment.provider_payment_id
    ) {
      return NextResponse.json(
        {
          error:
            "No encontramos el PaymentIntent original.",
        },
        { status: 400 }
      );
    }

    const jobAmount = dinero(payment.job_amount);
    const customerTotal = dinero(
      payment.customer_charge_amount ?? payment.customer_total_amount
    );

    if (
      !Number.isFinite(jobAmount) ||
      jobAmount <= 0 ||
      !Number.isFinite(customerTotal) ||
      customerTotal <= 0
    ) {
      return NextResponse.json(
        {
          error:
            "Los importes guardados del pago no son válidos.",
        },
        { status: 400 }
      );
    }

    if (
      esPagoReasignado &&
      dinero(reassignmentLiveCustomerTotal) !==
        dinero(customerTotal)
    ) {
      return NextResponse.json(
        {
          error:
            "Las fuentes físicas del pago reasignado no coinciden con el total económico del trabajo. No se procesó ninguna cancelación.",
        },
        { status: 409 }
      );
    }

    // ======================================================
    // 7. CALCULAR DISTRIBUCIÓN
    // ======================================================

    const serviceFeeAmount = dinero(
      payment.customer_fee_amount ??
        Math.max(0, customerTotal - jobAmount)
    );

    const terms = await cancellationTerms(payment.referral_credit_reservation_id, requestId, user.id);
    const stage = serviceRequest.job_stage;
    if (stage && stage !== "on_the_way" && stage !== "arrived") {
      throw new FinancialGuardError("Etapa no verificable.");
    }
    const travel = stage === "on_the_way";
    const arrived = stage === "arrived";
    const jobCents = cents(jobAmount);
    const rounded = (value: number, bp: number) => {
      if (!Number.isSafeInteger(value * bp + 5000)) throw new FinancialGuardError("Importe fuera de rango.");
      return Math.floor((value * bp + 5000) / 10000);
    };
    // Unversioned contracts retain the historical terms and independent rounding.
    const penaltyBp = terms ? (travel ? terms.travel : arrived ? terms.arrived : 0)
      : (travel ? 1250 : arrived ? 2350 : 500);
    const penaltyPercent = penaltyBp / 100;
    const penaltyCents = terms ? rounded(jobCents, penaltyBp) : cents(jobAmount * (penaltyPercent / 100));
    const providerJobPercent = terms ? penaltyBp * terms.pro / 1000000 : (travel ? 5.5 : arrived ? 12 : 0);
    const proCents = terms ? rounded(penaltyCents, terms.pro) : cents(jobAmount * (providerJobPercent / 100));
    const penaltyAmount = penaltyCents / 100;
    const providerAwardAmount = proCents / 100;
    const relydoStageAmount = (terms ? penaltyCents - proCents :
      cents(jobAmount * ((travel ? 7 : arrived ? 11.5 : 5) / 100))) / 100;

    // Promotional credit is not refundable cash. Keep the Pro compensation rule,
    // and fund refunds/RELYDO retention solely from the actual charge snapshot.
    if (providerAwardAmount > customerTotal) {
      return NextResponse.json({ error: "La compensación de cancelación supera los fondos cobrados; requiere revisión sin mover dinero." }, { status: 409 });
    }
    const relydoCancellationAmount = dinero(
      Math.min(serviceFeeAmount + relydoStageAmount, Math.max(0, customerTotal - providerAwardAmount))
    );

    const customerRefundAmount = dinero(
      Math.min(Math.max(0, jobAmount - penaltyAmount), Math.max(0, customerTotal - providerAwardAmount - relydoCancellationAmount))
    );

    if (
      !Number.isFinite(serviceFeeAmount) ||
      serviceFeeAmount < 0 ||
      !Number.isFinite(penaltyAmount) ||
      !Number.isFinite(providerAwardAmount) ||
      !Number.isFinite(relydoStageAmount) ||
      !Number.isFinite(relydoCancellationAmount) ||
      !Number.isFinite(customerRefundAmount)
    ) {
      return NextResponse.json(
        {
          error:
            "No pudimos calcular correctamente la cancelación.",
        },
        { status: 500 }
      );
    }

    const previouslyReturned = esPagoReasignado ? 0 : baselineRefunded(payment.refunded_amount, payment.id);
    if (!Number.isFinite(previouslyReturned) || previouslyReturned < 0 || previouslyReturned > customerRefundAmount) {
      throw new FinancialGuardError("El reembolso previo no coincide con esta cancelación.");
    }
    const response = quote({ kind: "customer", paymentId: payment.id, paid: customerTotal,
      fee: serviceFeeAmount, penaltyPercent, penalty: penaltyAmount, professional: providerAwardAmount,
      retained: relydoCancellationAmount, previouslyReturned, refund: dinero(customerRefundAmount - previouslyReturned) }, !!terms);
    if (response) return response;
    // ======================================================
    // 8. PREVALIDAR STRIPE CONNECT DEL PROFESIONAL
    // ======================================================

    let providerAccountId: string | null = null;

    if (providerAwardAmount > 0) {
      const {
        data: providerProfile,
        error: providerProfileError,
      } = await supabaseAdmin
        .from("provider_profiles")
        .select(`
          user_id,
          stripe_account_id
        `)
        .eq("user_id", payment.provider_id)
        .maybeSingle();

      if (providerProfileError) {
        return NextResponse.json(
          {
            error:
              "No pudimos consultar la configuración de pagos del profesional.",
          },
          { status: 500 }
        );
      }

      if (!providerProfile?.stripe_account_id) {
        return NextResponse.json(
          {
            error:
              "El profesional no tiene Stripe Connect configurado. No se procesó la cancelación.",
          },
          { status: 400 }
        );
      }

      const account =
        await stripe.accounts.retrieve(
          providerProfile.stripe_account_id
        );

      if (
        account.capabilities?.transfers !== "active"
      ) {
        return NextResponse.json(
          {
            error:
              "La cuenta Stripe del profesional no puede recibir la compensación de cancelación.",
          },
          { status: 400 }
        );
      }

      providerAccountId =
        providerProfile.stripe_account_id;
    }

    // ======================================================
    // 9. COMPENSAR AL PROFESIONAL
    // ======================================================

    let sources: PlanSources;
    let previousRefunded: number | undefined;
    if (esPagoReasignado) {
      sources = await cancellationSources({ requestId, paymentId: payment.id, sources: reassignmentSources,
        refundAmount: customerRefundAmount, awardAmount: providerAwardAmount, providerId: payment.provider_id,
        destination: providerAccountId || "", currency: payment.currency || settings.currency || "usd",
        stage: serviceRequest.job_stage || "contracted", reason, penaltyPercent, providerPercent: providerJobPercent });
    } else {
      previousRefunded = previouslyReturned;
      const refundRemaining = dinero(customerRefundAmount - previousRefunded);
      const intent = await stripe.paymentIntents.retrieve(payment.provider_payment_id!);
      const charge = typeof intent.latest_charge === "string" ? intent.latest_charge : intent.latest_charge?.id;
      const metadata = { request_id: requestId, payment_id: String(payment.id),
        cancellation_stage: serviceRequest.job_stage || "contracted", cancellation_penalty_percent: penaltyPercent.toFixed(2) };
      sources = [{ key: `payment:${payment.id}`, paymentIntentId: payment.provider_payment_id!,
        transfer: providerAwardAmount > 0 ? { amount: cents(providerAwardAmount), currency: (payment.currency || settings.currency || "usd").toLowerCase(),
          destination: providerAccountId!, source_transaction: charge, transfer_group: `relydo_request_${requestId}`,
          metadata: { ...metadata, professional_id: String(payment.provider_id), cancellation_provider_percent: providerJobPercent.toFixed(2),
            cancellation_provider_amount: providerAwardAmount.toFixed(2), payment_type: "customer_cancellation" } } : null,
        refund: refundRemaining > 0 ? { payment_intent: payment.provider_payment_id!, amount: cents(refundRemaining), reason: "requested_by_customer",
          metadata: { ...metadata, customer_refund_amount: customerRefundAmount.toFixed(2), payment_type: "customer_cancellation_refund" } } : null,
      }];
    }
    const projection = previousResolution && !previousResolution.decision.cancellation36 ? undefined : {
      expectedRefunds: Object.fromEntries(sources.filter(item => item.transfer).map(item => {
        const source = reassignmentSources.find(row => row.stripe_payment_intent_id === item.paymentIntentId);
        const prior = esPagoReasignado ? source?.refundedAmount : previouslyReturned;
        if (prior === undefined) throw new FinancialGuardError("Falta el saldo previo de la fuente.");
        return [item.paymentIntentId, cents(prior) + Number(item.refund?.amount ?? 0)];
      })),
      payment: payment.id, reassignment: paymentReassignment?.id ?? null,
      stage: serviceRequest.job_stage || "contracted", percent: penaltyPercent, penalty: penaltyAmount,
      professional: providerAwardAmount, platform: relydoCancellationAmount, refund: customerRefundAmount
    };
    const effects = await executeCancellationPlan(requestId, sources, previousRefunded, undefined, projection);
    const stripeTransferIds = effects.transfers, stripeRefundIds = effects.refunds;
    const stripeTransferId = stripeTransferIds[0] || null, stripeRefundId = stripeRefundIds[0] || null;
    const refundStatus = stripeRefundIds.length ? "succeeded" : null;

    // ======================================================
    // 11. CANCELAR LA SOLICITUD EN SUPABASE
    // ======================================================

    const { error: cancelError } =
      await supabaseUser.rpc("cancel_job", {
        p_request_id: requestId,
        p_reason: reason,
      });

    if (cancelError) {
      return NextResponse.json(
        {
          error:
            "Stripe procesó la distribución, pero RELYDO no pudo marcar la solicitud como cancelada. Las operaciones económicas están protegidas contra duplicados; revisa el estado antes de reintentar.",
          stripeTransferId,
          stripeTransferIds,
          stripeRefundId,
          stripeRefundIds,
        },
        { status: 500 }
      );
    }

    // ======================================================
    // 12. GUARDAR RESULTADO ECONÓMICO
    // ======================================================

    // New projections are committed by cancel_job itself. Preserve pre-policy recovery.
    if (!projection) {
      const now = new Date().toISOString();

      const { error: updatePaymentError } =
        await supabaseAdmin
          .from("payments")
          .update({
            status: "cancelled",
            refunded_amount:
              customerRefundAmount,
            cancellation_stage:
              serviceRequest.job_stage ||
              "contracted",
            cancellation_penalty_percent:
              penaltyPercent,
            cancellation_penalty_amount:
              penaltyAmount,
            cancellation_provider_amount:
              providerAwardAmount,
            cancellation_platform_amount:
              relydoCancellationAmount,
            cancellation_processed_at:
              now,
            updated_at: now,
          })
          .eq("id", payment.id);

      if (updatePaymentError) {
        return NextResponse.json(
          {
            error:
              "La solicitud ya quedó cancelada y Stripe procesó la distribución, pero RELYDO no pudo actualizar payments. No repitas manualmente la operación.",
            requestCancelled: true,
            stripeTransferId,
            stripeTransferIds,
            stripeRefundId,
            stripeRefundIds,
          },
          { status: 500 }
        );
      }

      if (paymentReassignment) {
        const {
          error:
            updateReassignmentError,
        } = await supabaseAdmin
          .from("payment_reassignments")
          .update({
            status: "cancelled",
            updated_at: now,
          })
          .eq("id", paymentReassignment.id);

        if (updateReassignmentError) {
          return NextResponse.json(
            {
              error:
                "La solicitud, Stripe y el pago ya quedaron resueltos, pero RELYDO no pudo cerrar la reasignación. No repitas manualmente la operación.",
              requestCancelled: true,
              stripeTransferId,
              stripeTransferIds,
              stripeRefundId,
              stripeRefundIds,
            },
            { status: 500 }
          );
        }
      }

    }
    const compensationPending = Boolean(projection && providerAwardAmount > 0);
    if (!compensationPending) await settleJobResolution(supabaseAdmin, requestId, "customer_cancel");

    if (
      serviceRequest.preferred_provider_id
    ) {
      try {
        await sendRelydoNotification({
          userId:
            serviceRequest.preferred_provider_id,
          type:
            "job_cancelled_by_customer",
          title:
            "Trabajo cancelado por el cliente",
          titleEn:
            "Job cancelled by the customer",
          message: `${
            serviceRequest.title ||
            "Trabajo RELYDO"
          }: el cliente canceló el trabajo.${
            providerAwardAmount > 0
              ? ` Compensación por cancelación: $${providerAwardAmount.toFixed(
                  2
                )}.`
              : ""
          }`,
          messageEn: `${
            serviceRequest.title ||
            "RELYDO job"
          }: the customer cancelled the job.${
            providerAwardAmount > 0
              ? ` Cancellation compensation: $${providerAwardAmount.toFixed(
                  2
                )}.`
              : ""
          }`,
          requestId,
          url: `/trabajos/${requestId}`,
        });
      } catch (notificationError) {
        console.warn(
          "La cancelación se completó, pero no pudimos notificar al profesional:",
          notificationError
        );
      }
    }

    return NextResponse.json({
      success: true,
      requestId,
      cancellationStage:
        serviceRequest.job_stage ||
        "contracted",
      penaltyPercent,
      penaltyAmount,
      providerAwardAmount,
      relydoCancellationAmount,
      customerRefundAmount,
      stripeTransferId,
      stripeTransferIds,
      stripeRefundId,
      stripeRefundIds,
      compensationPending,
      refundStatus,
    });
  } catch (error) {
    if (error instanceof FinancialGuardError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error(
      "Error procesando cancelación del cliente:",
      error
    );

    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "No se pudo procesar la cancelación.",
      },
      { status: 500 }
    );
  }
}
