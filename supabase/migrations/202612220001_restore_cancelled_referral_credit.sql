-- P07-01. Verify cash by physical source before reservation and again at settlement.
-- Only this final RPC projects a full v2 cancellation. Stripe receipts survive retries.
CREATE FUNCTION public.restore_cancelled_referral_credit(
 p_request_id uuid, p_decision jsonb, p_check_only boolean
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
 job public.service_requests%ROWTYPE;
 r public.referral_credit_checkouts%ROWTYPE;
 pay public.payments%ROWTYPE;
 d jsonb := p_decision->'fullRefund';
 v_plan jsonb := p_decision->'plan';
 actor uuid := (d->>'actor')::uuid;
 admin_cancel boolean := d->>'cause'='relydo';
 src record;
 prior numeric;
 remaining numeric;
 total numeric := 0;
 entries integer := 0;
 funded boolean;
 proof jsonb;
 n integer := 0;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' OR p_check_only IS NULL
    OR actor IS NULL OR coalesce(d->>'cause','') NOT IN ('relydo','provider')
    OR length(trim(coalesce(d->>'reason',''))) NOT BETWEEN 1 AND 500
    OR jsonb_typeof(v_plan) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'INVALID_AUTHORITY'; END IF;
 PERFORM public.co_lock_job(p_request_id);
 SELECT * INTO STRICT job FROM public.service_requests WHERE id=p_request_id FOR UPDATE;
 IF admin_cancel THEN
   PERFORM 1 FROM public.profiles WHERE id=actor AND role='admin' AND admin_role='super_admin' FOR SHARE;
   IF NOT FOUND THEN RAISE EXCEPTION 'ADMIN_REQUIRED'; END IF;
 ELSIF actor IS DISTINCT FROM job.customer_id THEN RAISE EXCEPTION 'CUSTOMER_REQUIRED'; END IF;
 PERFORM 1 FROM public.profiles WHERE id=job.customer_id FOR UPDATE;
 SELECT * INTO STRICT r FROM public.referral_credit_checkouts
 WHERE request_id=job.id AND customer_id=job.customer_id AND state='consumed'
 AND snapshot->>'cancel_policy'='v2' AND id=(d->>'checkout')::uuid FOR UPDATE;
 SELECT * INTO STRICT pay FROM public.payments WHERE id=(d->>'payment')::uuid
 AND request_id=job.id AND customer_id=job.customer_id AND payment_provider='stripe'
 AND upper(currency)='USD' AND paid_at IS NOT NULL AND released_at IS NULL AND stripe_transfer_id IS NULL FOR UPDATE;
 IF NOT EXISTS (SELECT 1 FROM public.payments WHERE request_id=job.id AND customer_id=r.customer_id
     AND referral_credit_reservation_id=r.id AND referral_credit_applied*100=r.amount_cents
     AND customer_charge_amount*100=r.charge_cents AND paid_at IS NOT NULL)
 OR NOT EXISTS (SELECT 1 FROM public.referral_credit_movements WHERE checkout_id=r.id
     AND customer_id=r.customer_id AND kind='reserve' AND amount_cents=-r.amount_cents)
 OR NOT EXISTS (SELECT 1 FROM public.referral_credit_movements WHERE checkout_id=r.id
     AND customer_id=r.customer_id AND kind='consume' AND amount_cents=0)
 THEN RAISE EXCEPTION 'INVALID_CREDIT_HISTORY'; END IF;
 IF job.status='cancelled' THEN
   RETURN NOT p_check_only AND EXISTS (SELECT 1 FROM public.job_financial_resolutions f
     WHERE f.request_id=job.id AND f.owner='customer_cancel' AND f.state='settled' AND f.decision=p_decision)
     AND pay.status='refunded' AND pay.refunded_amount=coalesce(pay.customer_charge_amount,pay.customer_total_amount)
     AND (r.amount_cents=0 OR EXISTS (SELECT 1 FROM public.referral_credit_movements
       WHERE checkout_id=r.id AND kind='return' AND customer_id=r.customer_id AND amount_cents=r.amount_cents));
 END IF;
 PERFORM public.co_assert_job_operation(job.id,'cancel');
 IF public.co_claim_blocks_finance(job.id) OR EXISTS (SELECT 1 FROM public.change_orders
    WHERE request_id=job.id AND status IN ('pending','accepted')) THEN RAISE EXCEPTION 'RESOLUTION_REQUIRED'; END IF;
 IF job.status='open' THEN
   PERFORM 1 FROM public.payment_reassignments WHERE request_id=job.id AND original_payment_id=pay.id
      AND status IN ('available','pending_replacement') FOR UPDATE;
   IF NOT FOUND THEN RAISE EXCEPTION 'NO_PROVIDER_RELEASE'; END IF;
 ELSIF NOT admin_cancel OR job.status IS DISTINCT FROM 'in_progress' OR job.job_stage='working'
    OR pay.provider_id IS DISTINCT FROM job.preferred_provider_id THEN RAISE EXCEPTION 'INVALID_JOB_STAGE';
 END IF;
 IF NOT p_check_only AND NOT EXISTS (SELECT 1 FROM public.job_financial_resolutions f
   WHERE f.request_id=job.id AND f.owner='customer_cancel' AND f.decision=p_decision AND f.plan=v_plan)
 THEN RAISE EXCEPTION 'UNRESERVED_PLAN'; END IF;
 IF NOT p_check_only AND (public.settle_job_financial_resolution(job.id,'customer_cancel')->>'settled') IS DISTINCT FROM 'true'
 THEN RAISE EXCEPTION 'UNSETTLED_CANCELLATION'; END IF;
 PERFORM 1 FROM public.payment_reassignment_funding_sources WHERE payment_id=pay.id FOR UPDATE;
 funded := FOUND;
 IF NOT funded AND (pay.referral_credit_reservation_id IS DISTINCT FROM r.id OR
    EXISTS (SELECT 1 FROM public.payment_reassignments WHERE replacement_payment_id=pay.id))
 THEN RAISE EXCEPTION 'MISSING_FUNDING'; END IF;
 FOR src IN
   SELECT id::text AS sid,stripe_payment_intent_id AS intent,allocated_customer_amount*100 AS cash,
     transferred_at IS NOT NULL OR stripe_transfer_id IS NOT NULL AS moved
   FROM public.payment_reassignment_funding_sources WHERE payment_id=pay.id
   UNION ALL SELECT NULL,pay.provider_payment_id,pay.customer_charge_amount*100,false WHERE NOT funded
 LOOP
   IF src.moved OR src.cash IS NULL OR src.cash<0 OR src.cash<>trunc(src.cash) OR nullif(src.intent,'') IS NULL
   THEN RAISE EXCEPTION 'INVALID_CASH_SOURCE'; END IF;
   total := total + src.cash;
   IF funded THEN
     IF EXISTS (SELECT 1 FROM public.payment_reassignment_source_refunds l WHERE l.funding_source_id::text=src.sid
       AND (l.stripe_payment_intent_id IS DISTINCT FROM src.intent OR l.refunded_amount IS NULL OR l.refunded_amount<=0
         OR nullif(l.stripe_refund_id,'') IS NULL))
     THEN RAISE EXCEPTION 'INVALID_REFUND_HISTORY'; END IF;
     SELECT coalesce(sum(l.refunded_amount*100),0) INTO prior
     FROM public.payment_reassignment_source_refunds l WHERE l.funding_source_id::text=src.sid
       AND NOT EXISTS (SELECT 1 FROM public.job_financial_steps s WHERE s.request_id=job.id
         AND s.kind='refund' AND s.receipt->>'id'=l.stripe_refund_id
         AND s.receipt#>>'{source,fundingSourceId}'=src.sid AND (s.receipt->>'amount')::numeric=l.refunded_amount*100);
   ELSE prior := pay.refunded_amount*100; END IF;
   remaining := src.cash-prior;
   IF prior IS NULL OR prior<0 OR remaining<0 OR remaining<>trunc(remaining) THEN RAISE EXCEPTION 'INVALID_PRIOR'; END IF;
   n := n+1;
   SELECT e INTO STRICT proof FROM jsonb_array_elements(d->'cash') e WHERE e->>'intent'=src.intent;
   IF nullif(proof->>'charge','') IS NULL OR (proof->>'received')::numeric IS DISTINCT FROM remaining+
      (SELECT coalesce(sum((e->>'amount')::numeric),0) FROM jsonb_array_elements(d->'prior') e
        WHERE e->>'charge'=proof->>'charge' AND e->>'intent'=src.intent)
   THEN RAISE EXCEPTION 'CHARGE_HISTORY_MISMATCH'; END IF;
   IF funded AND EXISTS (SELECT 1 FROM public.payment_reassignment_source_refunds l
     WHERE l.funding_source_id::text=src.sid AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(d->'prior') e
       WHERE e->>'id'=l.stripe_refund_id AND e->>'intent'=src.intent AND e->>'charge'=proof->>'charge'
         AND (e->>'amount')::numeric=l.refunded_amount*100)
       AND NOT EXISTS (SELECT 1 FROM public.job_financial_steps s WHERE s.request_id=job.id AND s.kind='refund'
         AND s.receipt->>'id'=l.stripe_refund_id AND s.receipt#>>'{source,fundingSourceId}'=src.sid
         AND (s.receipt->>'amount')::numeric=l.refunded_amount*100))
   THEN RAISE EXCEPTION 'SOURCE_RECEIPT_MISMATCH'; END IF;
   IF remaining>0 THEN
     entries := entries+1;
     IF (SELECT count(*) FROM jsonb_array_elements(v_plan) e WHERE e->>'kind'='refund' AND e->>'currency'='usd' AND e->>'chargeId'=proof->>'charge'
         AND e#>>'{source,paymentId}'=pay.id::text AND e#>>'{source,paymentIntentId}'=src.intent
         AND (e#>>'{source,fundingSourceId}') IS NOT DISTINCT FROM src.sid
         AND e#>>'{params,payment_intent}'=src.intent AND (e#>>'{params,amount}')::numeric=remaining)<>1
     THEN RAISE EXCEPTION 'REFUND_AMOUNT_MISMATCH'; END IF;
   END IF;
   IF funded AND NOT p_check_only AND (SELECT coalesce(sum(refunded_amount*100),0)
     FROM public.payment_reassignment_source_refunds WHERE funding_source_id::text=src.sid)<>src.cash
   THEN RAISE EXCEPTION 'INCOMPLETE_LEDGER'; END IF;
 END LOOP;
 IF n IS DISTINCT FROM jsonb_array_length(d->'cash')
    OR n<>(SELECT count(DISTINCT e->>'charge') FROM jsonb_array_elements(d->'cash') e)
    OR jsonb_array_length(d->'prior') IS DISTINCT FROM (SELECT count(DISTINCT e->>'id') FROM jsonb_array_elements(d->'prior') e)
    OR entries<>jsonb_array_length(v_plan) OR total<=0 OR total IS DISTINCT FROM coalesce(pay.customer_charge_amount,pay.customer_total_amount)*100
 THEN RAISE EXCEPTION 'CASH_TOTAL_MISMATCH'; END IF;
 IF p_check_only THEN RETURN true; END IF;
 UPDATE public.service_requests SET status='cancelled',cancelled_at=now(),cancellation_reason=d->>'reason' WHERE id=job.id;
 UPDATE public.offers SET status='rejected' WHERE request_id=job.id AND status IN ('pending','selected');
 UPDATE public.payments SET refunded_amount=total/100,status='refunded',cancellation_stage=CASE WHEN admin_cancel THEN 'relydo' ELSE 'open_after_provider_release' END,
    cancellation_penalty_percent=0,cancellation_penalty_amount=0,cancellation_provider_amount=0,
    cancellation_platform_amount=0,cancellation_processed_at=now(),updated_at=now() WHERE id=pay.id;
 UPDATE public.payment_reassignments SET status='cancelled',updated_at=now() WHERE request_id=job.id
    AND status IN ('available','pending_replacement','applied') AND (original_payment_id=pay.id OR replacement_payment_id=pay.id);
 IF r.amount_cents>0 THEN
   INSERT INTO public.referral_credit_movements(checkout_id,customer_id,kind,amount_cents)
   VALUES(r.id,r.customer_id,'return',r.amount_cents) ON CONFLICT(checkout_id,kind) DO NOTHING;
   IF NOT EXISTS (SELECT 1 FROM public.referral_credit_movements WHERE checkout_id=r.id
     AND customer_id=r.customer_id AND kind='return' AND amount_cents=r.amount_cents)
   THEN RAISE EXCEPTION 'CREDIT_RECEIPT_MISMATCH'; END IF;
 END IF;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.restore_cancelled_referral_credit(uuid,jsonb,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.restore_cancelled_referral_credit(uuid,jsonb,boolean) TO service_role;
