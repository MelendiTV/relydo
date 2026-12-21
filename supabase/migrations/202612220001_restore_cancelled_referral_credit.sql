-- P07-01: compensate a consumed promotion only after a final provider-release refund.
-- No cash, balance override, or change to the consumed checkout.
CREATE FUNCTION public.restore_cancelled_referral_credit(
 p_request_id uuid, p_checkout_id uuid, p_check_only boolean
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
 r public.referral_credit_checkouts%ROWTYPE;
 job public.service_requests%ROWTYPE;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' OR p_check_only IS NULL THEN
   RAISE EXCEPTION 'SERVICE_ROLE_REQUIRED';
 END IF;
 PERFORM public.co_lock_job(p_request_id);
 SELECT * INTO STRICT job FROM public.service_requests WHERE id=p_request_id FOR UPDATE;
 PERFORM 1 FROM public.profiles WHERE id=job.customer_id FOR UPDATE;
 SELECT * INTO STRICT r FROM public.referral_credit_checkouts
 WHERE id=p_checkout_id AND request_id=job.id AND customer_id=job.customer_id
 AND state='consumed' AND amount_cents>0 AND snapshot->>'cancel_policy'='v2' FOR UPDATE;
 IF NOT EXISTS (SELECT 1 FROM public.payments WHERE request_id=job.id AND customer_id=r.customer_id
     AND referral_credit_reservation_id=r.id AND referral_credit_applied*100=r.amount_cents AND paid_at IS NOT NULL)
 OR NOT EXISTS (SELECT 1 FROM public.referral_credit_movements WHERE checkout_id=r.id
     AND customer_id=r.customer_id AND kind='reserve' AND amount_cents=-r.amount_cents)
 OR NOT EXISTS (SELECT 1 FROM public.referral_credit_movements WHERE checkout_id=r.id
     AND customer_id=r.customer_id AND kind='consume' AND amount_cents=0)
 THEN RAISE EXCEPTION 'INVALID_CREDIT_HISTORY'; END IF;
 IF p_check_only THEN
   RETURN job.status='open' AND EXISTS (SELECT 1 FROM public.payment_reassignments
     WHERE request_id=job.id AND status IN ('available','pending_replacement'));
 END IF;
 IF job.status IS DISTINCT FROM 'cancelled' OR NOT EXISTS (
   SELECT 1 FROM public.job_financial_resolutions f WHERE f.request_id=job.id
    AND f.owner='customer_cancel' AND f.decision->>'restoreCheckout'=r.id::text
    AND jsonb_array_length(f.plan)>0
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(f.plan) e WHERE e->>'kind' IS DISTINCT FROM 'refund')
 ) OR NOT EXISTS (SELECT 1 FROM public.payment_reassignments WHERE request_id=job.id
   AND status IN ('available','pending_replacement','cancelled'))
 THEN RAISE EXCEPTION 'INVALID_CANCELLED_CREDIT'; END IF;
 IF (public.settle_job_financial_resolution(job.id,'customer_cancel')->>'settled') IS DISTINCT FROM 'true'
 THEN RAISE EXCEPTION 'UNSETTLED_CANCELLATION'; END IF;
 INSERT INTO public.referral_credit_movements(checkout_id,customer_id,kind,amount_cents)
 VALUES(r.id,r.customer_id,'return',r.amount_cents) ON CONFLICT(checkout_id,kind) DO NOTHING;
 IF NOT EXISTS (SELECT 1 FROM public.referral_credit_movements WHERE checkout_id=r.id
   AND customer_id=r.customer_id AND kind='return' AND amount_cents=r.amount_cents)
 THEN RAISE EXCEPTION 'CREDIT_RECEIPT_MISMATCH'; END IF;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.restore_cancelled_referral_credit(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.restore_cancelled_referral_credit(uuid,uuid,boolean) TO service_role;
