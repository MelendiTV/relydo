/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS Node test harness; VM dependencies are explicitly isolated. */
// Isolated PostgreSQL in memory. No credentials, network or Stripe operations.
const {test,before,beforeEach,after}=require('node:test');
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {PGlite}=require(process.env.RELYDO_PGLITE_MODULE||'@electric-sql/pglite');
const migration=fs.readFileSync(path.join(__dirname,'../supabase/migrations/202609150002_change_order_lifecycle_guard.sql'),'utf8');
const job='00000000-0000-4000-8000-000000000001',co='00000000-0000-4000-8000-000000000002',customer='00000000-0000-4000-8000-000000000003',provider='00000000-0000-4000-8000-000000000004';
let pg;
const call=async(name,args)=> (await pg.query('select public.'+name+'('+args.map((_,i)=>'$'+(i+1)).join(',')+') r',args)).rows[0].r;
const reserve=(owner='automatic_release',decision={})=>call('reserve_job_financial_resolution',[job,owner,JSON.stringify(decision)]);
const paid=(complete=true)=>pg.exec("update public.change_orders set payment_status='paid',stripe_payment_intent_id='pi_fake',paid_at=now(),additional_customer_total_amount=21,additional_provider_net_amount=18"+(complete?"; update public.service_requests set status='completed'":""));
const vm=require('node:vm'),ts=require('typescript');
const compiled=ts.transpileModule(fs.readFileSync(path.join(__dirname,'../app/lib/jobFinancialGuard.ts'),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
const helperModule={exports:{}};
vm.runInNewContext(compiled,{exports:helperModule.exports,module:helperModule,require(name){throw Error('Unexpected runtime dependency: '+name);},Date,Number,Error});
before(async()=>{
 pg=new PGlite();
 await pg.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth;
    create function auth.role() returns text language sql as 'select current_setting(''request.jwt.claim.role'',true)';
    grant usage on schema public,auth to anon,authenticated,service_role;
    create table public.service_requests(id uuid primary key,customer_id uuid,preferred_provider_id uuid,status text,job_stage text);
    create table public.job_claims(id uuid primary key default gen_random_uuid(),request_id uuid,status text);
    create table public.change_orders(
      id uuid primary key,request_id uuid not null references public.service_requests(id) on delete cascade,
      customer_id uuid not null,provider_id uuid not null,original_amount numeric not null,additional_amount numeric not null,new_total_amount numeric not null,
      status text not null,payment_status text not null default 'unpaid',stripe_checkout_session_id text,stripe_payment_intent_id text,
      updated_at timestamptz not null default now(),paid_at timestamptz,
      additional_customer_fee_percent numeric(10,2),additional_customer_fee_amount numeric(12,2),additional_customer_total_amount numeric(12,2),
      additional_provider_commission_percent numeric(10,2),additional_provider_commission_amount numeric(12,2),
      additional_provider_net_amount numeric(12,2),additional_platform_revenue_amount numeric(12,2),stripe_transfer_id text,released_at timestamptz);
    create unique index change_orders_stripe_checkout_session_unique on public.change_orders(stripe_checkout_session_id) where stripe_checkout_session_id is not null;
  `);
 await pg.exec(`create function auth.uid() returns uuid language sql as 'select null::uuid';
 alter table public.service_requests add column completion_review_status text,add column completion_approved_at timestamptz,add column completed_at timestamptz,add column cancelled_at timestamptz,add column cancellation_reason text;
 alter table public.job_claims add column resolution_type text,add column provider_award_amount numeric,add column customer_refund_amount numeric;
 create table public.payment_reassignments(id uuid primary key default gen_random_uuid(),request_id uuid,status text);`);
 await pg.exec(fs.readFileSync(path.join(__dirname,'../supabase/migrations/202609150001_change_order_payment_foundation.sql'),'utf8'));
 // Minimal legacy bodies exercise wrapper signatures and original behavior.
 // Full Supabase RPC bodies/other triggers still need integration testing.
 for(const name of ['cancel_job','release_job_by_provider','complete_job','approve_job_completion','submit_job_for_completion_review','prepare_payment_reassignment','update_job_stage','create_customer_claim_secure']) {
  const action=name==='cancel_job'?"update public.service_requests set status='cancelled' where id=p_request_id;":name==='release_job_by_provider'?"update public.service_requests set preferred_provider_id=null,status='open' where id=p_request_id;":['complete_job','approve_job_completion','submit_job_for_completion_review'].includes(name)?"update public.service_requests set status='completed' where id=p_request_id;":'null;';
  await pg.exec('create function public.'+name+'(p_request_id uuid'+(name==='cancel_job'?',p_reason text':'')+') returns void language plpgsql security definer as $$ begin '+action+' end $$');
 }
 for(const name of ['cleanup_failed_change_order','respond_to_change_order']) await pg.exec('create function public.'+name+'(p_change_order_id uuid) returns void language plpgsql security definer as $$ begin null; end $$');
 await pg.exec('create function public.finalize_payment_reassignment(p_reassignment_id uuid) returns void language plpgsql security definer as $$ begin null; end $$');
 await pg.exec(migration);
 await pg.exec(fs.readFileSync(path.join(__dirname,'../supabase/migrations/202609270001_change_order_refund_projection.sql'),'utf8'));
 await pg.exec("alter table public.payment_reassignments add column original_payment_id uuid, add column replacement_payment_id uuid, add column available_credit numeric, add column created_at timestamptz default now(), add column updated_at timestamptz;");
 await pg.exec(`
  create table profiles(id uuid primary key,role text,admin_role text);
  create table offers(request_id uuid,status text);
  create table payments(id uuid primary key,request_id uuid,customer_id uuid,provider_id uuid,payment_provider text,currency text,
   paid_at timestamptz,released_at timestamptz,stripe_transfer_id text,referral_credit_reservation_id uuid,referral_credit_applied numeric,
   customer_charge_amount numeric,customer_total_amount numeric,refunded_amount numeric,provider_payment_id text,status text,
   cancellation_stage text,cancellation_penalty_percent numeric,cancellation_penalty_amount numeric,cancellation_provider_amount numeric,
   cancellation_platform_amount numeric,cancellation_processed_at timestamptz,updated_at timestamptz);
  create table referral_credit_checkouts(id uuid,request_id uuid,customer_id uuid,state text,snapshot jsonb,amount_cents bigint,charge_cents bigint);
  create table referral_credit_movements(checkout_id uuid,customer_id uuid,kind text,amount_cents bigint,unique(checkout_id,kind));
  create table payment_reassignment_funding_sources(id uuid,payment_id uuid,stripe_payment_intent_id text,allocated_customer_amount numeric,transferred_at timestamptz,stripe_transfer_id text);
  create table payment_reassignment_source_refunds(funding_source_id uuid,stripe_payment_intent_id text,refunded_amount numeric,stripe_refund_id text);
 `);
 await pg.exec("alter table payment_reassignments add column if not exists updated_at timestamptz; create table provider_profiles(user_id uuid,stripe_account_id text); insert into provider_profiles values('"+provider+"','acct_fake')");
 await pg.exec(fs.readFileSync('supabase/migrations/202612260001_cancellation_settlement.sql','utf8'));
 await pg.exec(fs.readFileSync('supabase/migrations/202612220001_restore_cancelled_referral_credit.sql','utf8'));
});
beforeEach(async()=>{
 await pg.exec("reset role;set request.jwt.claim.role='service_role';truncate public.job_financial_steps,public.job_financial_resolutions,public.change_orders,public.job_claims,public.payment_reassignments,public.service_requests cascade;");
 await pg.query("insert into public.service_requests(id,customer_id,preferred_provider_id,status,job_stage) values($1,$2,$3,'in_progress','working')",[job,customer,provider]);
 await pg.query("insert into public.change_orders(id,request_id,customer_id,provider_id,original_amount,additional_amount,new_total_amount,status) values($1,$2,$3,$4,50,20,70,'accepted')",[co,job,customer,provider]);
});
after(async()=>{await pg?.close();});

// Complete POST handlers and the real helper/001/002 SQL. Only the external
// SDK transport, notifications and non-financial payment tables are simulated.
// cancel_job's minimal legacy body changes lifecycle; its 002 wrapper is real.
const paymentId='00000000-0000-4000-8000-000000000010';
const reassignmentId='00000000-0000-4000-8000-000000000011';
const fundingId='00000000-0000-4000-8000-000000000012';
const sqlTables=new Set(['service_requests','change_orders','job_claims','payment_reassignments','job_financial_resolutions','job_financial_steps']);
const resolution=async()=>(await pg.query('select * from public.job_financial_resolutions where request_id=$1',[job])).rows[0];
const steps=async()=>(await pg.query('select * from public.job_financial_steps where request_id=$1 order by kind,charge_id',[job])).rows;
async function setupJob(status='completed',stage=null) {
 await pg.exec('delete from public.change_orders; truncate payments');
 await pg.query("insert into payments(id,request_id,provider_id,status) values($1,$2,$3,'paid')",[paymentId,job,provider]);
 await pg.query('update public.service_requests set status=$1,job_stage=$2 where id=$3',[status,stage,job]);
}
function endpoint(kind='release', automatic='enabled') {
 const state={transfers:[],refunds:[],calls:[],writes:[],intentReads:[],failReceipt:false,failCancel:false,failPaymentSave:false,failLedger:false,
  rows:{referral_credit_checkouts:[],payments:[{id:paymentId,request_id:job,customer_id:customer,provider_id:provider,provider_net_amount:90,
   paid_at:'2019-12-31T00:00:00Z',job_amount:100,customer_total_amount:110,customer_fee_amount:10,refunded_amount:0,currency:'usd',status:'paid',
   payment_provider:'stripe',provider_payment_id:'pi_base',release_due_at:'2020-01-01T00:00:00Z',created_at:'2020-01-01',updated_at:'2020-01-01'}],
   provider_profiles:[{user_id:provider,stripe_account_id:'acct_fake'}],provider_active_sessions:[{user_id:provider,session_id:'session'}],
   payment_settings:[{id:'settings',active:true,currency:'usd'}],payment_reassignment_funding_sources:[],payment_reassignment_source_refunds:[]}};
 const stripe={charges:{retrieve:async id=>{if(state.failChargeRead)throw Error('charge unavailable');return {id,...state.charge,refunded:!!state.refundedCharges?.[id],amount_refunded:state.refundedCharges?.[id]||0,transfer_group:state.noChargeGroup?null:state.transfers.find(t=>t.source_transaction===id)?.transfer_group||'inherited_'+id};}},accounts:{retrieve:async()=>({capabilities:{transfers:'active'}})},
  paymentIntents:{retrieve:async id=>{state.intentReads.push(id);assert.ok(id);return {id,livemode:false,amount_received:state.received??11000,status:state.invalidIntent===id?'processing':'succeeded',currency:'usd',latest_charge:id.replace('pi_','ch_')};}},
  transfers:{list:async({transfer_group})=>({data:state.transfers.filter(t=>!transfer_group||t.transfer_group===transfer_group),has_more:!!state.moreTransfers}),create:async params=>{
   if(kind==='release'&&params.transfer_group&&!params.metadata.payment_type?.startsWith('customer_cancellation'))throw Error('You cannot use transfer_group if the source_transaction already has one set.');
   if(state.failTransferCharge===params.source_transaction)throw Error('simulated transfer failure');
   const item={...structuredClone(params),transfer_group:params.transfer_group||'inherited_'+params.source_transaction,id:'tr_'+(state.transfers.length+1),amount_reversed:0};state.transfers.push(item);return item;}},
  refunds:{list:async({charge})=>({data:state.refunds.filter(r=>r.charge===charge),has_more:!!state.moreRefunds}),create:async params=>{const item={...structuredClone(params),id:'re_'+(state.refunds.length+1),charge:params.payment_intent.replace('pi_','ch_'),currency:'usd',status:'succeeded'};state.refunds.push(item);return item;}}};
 const db={auth:{getUser:async()=>({data:{user:{id:kind==='release'?provider:(state.actor||customer)}}})},
  rpc:async(name,args)=>{
   state.calls.push([name,structuredClone(args)]);
   if(name==='restore_cancelled_referral_credit' && (state.denyRestore || (state.failFinal && !args.p_check_only))) return {error:{message:'denied'}};
   if((name==='record_job_financial_step'&&state.failReceipt)||(name==='cancel_job'&&state.failCancel))return {data:null,error:{message:'simulated failure'}};
   try{await pg.exec('set role service_role');return {data:await call(name,Object.values(args)),error:null};}
   catch(e){return {data:null,error:{message:e.message}};}
   finally{await pg.exec('reset role');}
  },
  from(table){
   const predicates=[];let offset=0,single=false,limit=Infinity,order=null,mutation=null;
   const q={select(){return q;},eq(k,v){predicates.push(r=>k==='refunded_amount'?Number(r[k])===v:r[k]===v);return q;},in(k,v){predicates.push(r=>v.includes(r[k]));return q;},
    not(k,op,v){assert.equal(op,'is');predicates.push(r=>(r[k]??null)!==v);return q;},
    lte(k,v){predicates.push(r=>r[k]<=v);return q;},
    is(k,v){predicates.push(r=>(r[k]??null)===v);return q;},order(k,{ascending}){order=[k,ascending];return q;},range(a,b){offset=a;limit=b+1;return q;},limit(n){limit=n;return q;},
    maybeSingle(){single=true;return q;},update(p){mutation=['update',p];return q;},upsert(p){mutation=['upsert',p];return q;},
    async then(resolve,reject){try{
     let rows=sqlTables.has(table)?(await pg.query('select * from public.'+table)).rows:state.rows[table];
     assert.ok(rows,'unexpected table '+table);
     rows=rows.filter(r=>predicates.every(p=>p(r)));
     if(order)rows.sort((a,b)=>String(a[order[0]]).localeCompare(String(b[order[0]]))*(order[1]?1:-1));
     rows=rows.slice(offset,limit);
     if(mutation){
      state.writes.push([table,structuredClone(mutation[1])]);
      if(state.linkLedger && table==='payment_reassignment_source_refunds'){
       const item=mutation[1];
       await pg.query("insert into payment_reassignment_source_refunds values($1,$2,$3,$4)",[item.funding_source_id,item.stripe_payment_intent_id,item.refunded_amount,item.stripe_refund_id]);
      }
      if((table==='payments'&&state.failPaymentSave&&mutation[1].released_at)||(table==='payment_reassignment_source_refunds'&&state.failLedger))return resolve({data:null,error:{message:'save failure'}});
      if(sqlTables.has(table)){
       assert.equal(mutation[0],'update');
       const entries=Object.entries(mutation[1]);
       for(const row of rows)await pg.query('update public.'+table+' set '+entries.map(([k],i)=>k+'=$'+(i+1)).join(',')+' where id=$'+(entries.length+1),[...entries.map(([,v])=>v),row.id]);
      }else if(mutation[0]==='upsert'){
       const item=state.rows[table].find(r=>r.stripe_refund_id===mutation[1].stripe_refund_id);
       if(item)Object.assign(item,mutation[1]);else state.rows[table].push(structuredClone(mutation[1]));
      }else for(const row of rows)Object.assign(row,mutation[1]);
     }
     resolve({data:structuredClone(single?(rows[0]||null):rows),error:null});
    }catch(e){reject(e);}}
   };return q;
  }};
 const file=kind==='release'?'payments/release':'customer/cancel-job';
 const code=ts.transpileModule(fs.readFileSync(path.join(__dirname,'../app/api',file,'route.ts'),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText;
 const routeModule={exports:{}};
 vm.runInNewContext(code,{module:routeModule,exports:routeModule.exports,Buffer,Date,Number,Error,console:{log(){},warn(){},error(){}},
  process:{env:{RELYDO_AUTOMATIC_RELEASE:automatic,RELYDO_CRON_SECRET:'fake-cron',STRIPE_SECRET_KEY:'fake',NEXT_PUBLIC_SUPABASE_URL:'https://invalid.example',SUPABASE_SECRET_KEY:'fake',NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY:'fake'}},
  require(name){
   if(name==='stripe')return function(){return stripe;};
   if(name==='@supabase/supabase-js')return {createClient:()=>db};
   if(name==='next/server')return {NextResponse:{json:(body,options)=>({body,status:options?.status||200})}};
   if(name.endsWith('/jobFinancialGuard'))return helperModule.exports;
   // These legacy payout fixtures have no customer referral. Referral-aware
   // SQL/Stripe behavior is exercised in customer-referral-awards*.test.cjs.
   if(name.endsWith('/customerReferralAwards'))return {awardCustomerReferral:async()=>({outcome:'not_referred'}),retryCustomerReferralAwards:async()=>{}};
   if(name.endsWith('/serverNotifications'))return {sendRelydoNotification:async()=>{}};
   if(name.endsWith('/adminPermissions')){
    const permissions={};
    vm.runInNewContext(ts.transpileModule(fs.readFileSync('app/lib/adminPermissions.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText,{exports:permissions});
    return permissions;
   }
   throw Error('Unexpected dependency '+name);
  }});
 const token='x.'+Buffer.from(JSON.stringify({session_id:'session'})).toString('base64url')+'.x';
 return {state,db,stripe,cron:()=>routeModule.exports.GET({headers:{get:()=>'Bearer fake-cron'}}),run:(extra={})=>routeModule.exports.POST({headers:{get:()=>`Bearer ${token}`},json:async()=>({requestId:job,reason:'test cancellation',...extra})})};
}

function versionedCancellation() {
 const f=endpoint('cancel');
 Object.assign(f.state.rows.payments[0],{customer_total_amount:105,customer_fee_amount:5,referral_credit_reservation_id:job});
 f.state.received=10500;
 f.state.rows.referral_credit_checkouts.push({id:job,customer_id:customer,request_id:job,state:'consumed',
  snapshot:{cancel_policy:'v2',cancel_travel_bp:'1000',cancel_arrived_bp:'2000',cancel_pro_bp:'8000'}});
 return f;
}
for(const [stage,refund,pro,platform] of [[null,100,0,5],['on_the_way',90,8,7],['arrived',80,16,9]]) {
 test('P07 accepted terms and confirmation '+stage,async()=>{
  await setupJob('in_progress',stage);
  const f=versionedCancellation(), preview=await f.run({preview:true}), summary=preview.body.summary;
  assert.equal(preview.status,200,JSON.stringify(preview));
  assert.deepEqual([summary.refund,summary.professional,summary.retained],[refund,pro,platform]);
  assert.equal((await f.run({summary:{...summary,refund:999}})).status,409);
  assert.equal(f.state.writes.length+f.state.transfers.length+f.state.refunds.length,0);
  const result=await f.run({summary});assert.equal(result.status,200,JSON.stringify(result));
  assert.equal((await f.run({summary})).status,200);
  assert.equal(f.state.refunds.length,1);assert.equal(f.state.transfers.length,0);
  assert.equal((await resolution()).state,pro?'executing':'settled');
 });
}
test('P07 round penalty once, allocate residual cent and never refund promotional credit as cash',async()=>{
 await setupJob('in_progress','on_the_way');const f=versionedCancellation();
 Object.assign(f.state.rows.payments[0],{job_amount:100.05,customer_total_amount:105.05,customer_charge_amount:102.05,referral_credit_applied:3});
 const q=(await f.run({preview:true})).body.summary;
 assert.deepEqual([q.penalty,q.professional,q.retained,q.refund],[10.01,8.01,7,87.04]);
});
async function fullFixture(prior=0){
 await pg.exec("truncate payments,profiles,referral_credit_checkouts,referral_credit_movements,payment_reassignment_funding_sources,payment_reassignment_source_refunds");
 await pg.query("insert into profiles values($1,'customer',null),($2,'admin','super_admin')",[customer,co]);
 await pg.query("insert into payments(id,request_id,customer_id,provider_id,payment_provider,currency,paid_at,referral_credit_reservation_id,referral_credit_applied,customer_charge_amount,customer_total_amount,refunded_amount,provider_payment_id,status) values($1,$2,$3,$4,'stripe','USD',now(),$2,0,105,105,$5,'pi_base','paid')",[paymentId,job,customer,provider,prior]);
 await pg.query("insert into referral_credit_checkouts values($1,$1,$2,'consumed',$3,0,10500)",[job,customer,JSON.stringify({cancel_policy:'v2'})]);
 await pg.query("insert into referral_credit_movements values($1,$2,'reserve',0),($1,$2,'consume',0)",[job,customer]);
}
test('P07 RELYDO requires orders and finance, binds reason and refunds residual only once',async()=>{
 await setupJob('in_progress','arrived');await fullFixture(15);
 const f=versionedCancellation();f.state.actor=co;
 f.state.rows.profiles=[{id:co,role:'admin',admin_role:'operations_manager'}];
 const args={responsibility:'relydo',reason:'verified internal cancellation'};
 assert.equal((await f.run({...args,preview:true})).status,403);
 f.state.rows.profiles[0].admin_role='super_admin';
 f.state.rows.payments[0].refunded_amount=15;
 f.state.refunds.push({id:'re_previous',charge:'ch_base',amount:1500,currency:'usd',status:'succeeded'});
 const preview=await f.run({...args,preview:true}),summary=preview.body.summary;
 assert.equal(preview.status,200,JSON.stringify(preview));assert.equal(summary.refund,90);
 assert.equal((await f.run({...args,reason:'changed',summary})).status,409);
 const result=await f.run({...args,summary});assert.equal(result.status,200,JSON.stringify(result));
 assert.equal((await resolution()).decision.fullRefund.actor,co);
 assert.equal((await resolution()).decision.fullRefund.reason,args.reason);
 assert.equal((await f.run({...args,summary})).status,200);
 assert.equal(f.state.refunds.length,2);assert.equal(f.state.refunds[1].amount,9000);
 assert.equal(f.state.transfers.length,0);
});

test('P07 RELYDO interrupted final projection resumes without a second refund',async()=>{
 await setupJob('in_progress','on_the_way');await fullFixture();
 const f=versionedCancellation();f.state.actor=co;f.state.rows.profiles=[{id:co,role:'admin',admin_role:'super_admin'}];
 f.state.rows.referral_credit_checkouts[0].amount_cents=0;
 const args={responsibility:'relydo',reason:'confirmed operating error'};
 const {body:{summary}}=await f.run({...args,preview:true});
 f.state.failFinal=true;
 assert.equal((await f.run({...args,summary})).status,409);assert.equal(f.state.refunds.length,1);
 f.state.failFinal=false;
 const resumed=await f.run({...args,preview:true});assert.equal(resumed.status,200,JSON.stringify(resumed));
 const done=await f.run({...args,summary:resumed.body.summary});
 assert.equal(done.status,200,JSON.stringify(done));assert.equal(f.state.refunds.length,1);
});

test('P07 provider release refunds the fee once',async()=>{
 await setupJob('open');await pg.query("insert into public.payment_reassignments(id,request_id,status,original_payment_id) values($1,$2,'available',$3)",[reassignmentId,job,paymentId]);
 await fullFixture();
 const f=versionedCancellation(), summary=(await f.run({preview:true})).body.summary;
 assert.equal(summary.refund,105);assert.equal(summary.retained,0);
 const result=await f.run({summary});assert.equal(result.status,200,JSON.stringify(result));assert.equal(f.state.refunds.length,1);
});
test('P07 full reassignment reconciles two sources and rejects an incorrect prior receipt before dispatch',async()=>{
 await setupJob('open');await fullFixture();
 await pg.query("insert into payment_reassignments(id,request_id,status,original_payment_id) values($1,$2,'available',$3)",[reassignmentId,job,paymentId]);
 const f=versionedCancellation();f.state.linkLedger=true;
 const parts=[[fundingId,'pi_one',55],[co,'pi_two',50]];
 for(const [id,intent,amount] of parts){
  await pg.query('insert into payment_reassignment_funding_sources values($1,$2,$3,$4,null,null)',[id,paymentId,intent,amount]);
  f.state.rows.payment_reassignment_funding_sources.push({id,payment_id:paymentId,stripe_payment_intent_id:intent,allocated_customer_amount:amount,transferred_at:null});
 }
 await pg.query("insert into payment_reassignment_source_refunds values($1,'pi_one',5,'re_earlier')",[fundingId]);
 f.state.rows.payment_reassignment_source_refunds.push({funding_source_id:fundingId,stripe_payment_intent_id:'pi_one',refunded_amount:5,stripe_refund_id:'re_earlier'});
 f.state.refunds.push({id:'re_wrong',charge:'ch_one',status:'succeeded',amount:500,currency:'usd'});
 const retrieve=f.stripe.paymentIntents.retrieve;
 f.stripe.paymentIntents.retrieve=async id=>({...await retrieve(id),amount_received:id==='pi_one'?5500:5000});
 const {body:{summary}}=await f.run({preview:true});assert.equal(summary.refund,100);
 assert.equal((await f.run({summary})).status,409);assert.equal(f.state.refunds.length,1);
 f.state.refunds[0].id='re_earlier';
 const result=await f.run({summary});assert.equal(result.status,200,JSON.stringify(result));
 assert.deepEqual(f.state.refunds.map(x=>x.amount),[500,5000,5000]);
 assert.equal((await pg.query("select sum(refunded_amount)::int n from payment_reassignment_source_refunds")).rows[0].n,105);
});
test('P07 terms are those accepted, even if the current rates change',async()=>{
 await setupJob('in_progress','arrived');const f=versionedCancellation();
 f.state.rows.referral_credit_checkouts[0].snapshot.cancel_arrived_bp='1500';
 const q=(await f.run({preview:true})).body.summary;
 assert.deepEqual([q.penalty,q.professional,q.retained,q.refund],[15,12,8,85]);
});
test('P07 missing credit restoration permission blocks provider refund before reservation',async()=>{
 await setupJob('open');await pg.query("insert into public.payment_reassignments(id,request_id,status,original_payment_id) values($1,$2,'available',$3)",[reassignmentId,job,paymentId]);
 const f=versionedCancellation();
 f.state.denyRestore=true;
 const {body:{summary}}=await f.run({preview:true});
 assert.equal((await f.run({summary})).status,409);
 assert.ok(f.state.calls.some(([name])=>name==='restore_cancelled_referral_credit'));
 assert.equal(f.state.writes.length+f.state.refunds.length+f.state.transfers.length,0);
});

test('P07-05: ordinary settlement must succeed before paid_out and resumes without another transfer',async()=>{
 await setupJob();const f=endpoint();const rpc=f.db.rpc;
 f.db.rpc=async(name,args)=>name==='settle_job_financial_resolution'?{error:{message:'interrupted'}}:rpc(name,args);
 assert.equal((await f.run()).status,409);
 assert.notEqual(f.state.rows.payments[0].status,'paid_out');
 assert.equal(f.state.transfers.length,1);
 f.db.rpc=rpc;
 assert.equal((await f.run()).status,200);
 assert.equal((await resolution()).state,'settled');
 assert.equal(f.state.rows.payments[0].status,'paid_out');
 assert.equal(f.state.transfers.length,1);
});
test('caller release -> helper -> SQL reserves full base plan and creates exactly one simulated transfer',async()=>{
 await setupJob();const f=endpoint();const result=await f.run();assert.equal(result.status,200,JSON.stringify(result));
 const r=await resolution();assert.equal(r.owner,'automatic_release');assert.equal(r.plan.length,1);
 const e=r.plan[0];assert.equal(e.kind,'transfer');assert.equal(e.direction,'to_provider');assert.equal(e.origin,'ch_base');
 assert.equal(e.destination,'acct_fake');assert.equal(e.currency,'usd');assert.equal(e.params.amount,9000);assert.equal(e.source.paymentId,paymentId);assert.equal(e.source.paymentIntentId,'pi_base');
 assert.equal(f.state.transfers.length,1);assert.equal((await steps()).length,1);
 assert.deepEqual(f.state.calls.find(([n])=>n==='reserve_job_financial_step')[1].p_params,e.params);
});
test('caller release exact retry keeps complete plan after local payment save and does not duplicate',async()=>{
 await setupJob();const f=endpoint();assert.equal((await f.run()).status,200);const decision=(await resolution()).decision;
 assert.equal((await f.run()).status,200);assert.deepEqual((await resolution()).decision,decision);assert.equal(f.state.transfers.length,1);
});
test('caller release recovers missing receipt before repeating the exact planned effect',async()=>{
 await setupJob();const f=endpoint();f.state.failReceipt=true;assert.equal((await f.run()).status,409);assert.equal(f.state.transfers.length,1);
 f.state.failReceipt=false;assert.equal((await f.run()).status,200);assert.equal(f.state.transfers.length,1);assert.ok((await steps())[0].receipt);
});
test('caller release includes a paid CO with its own PI and charge; retry retains released CO',async()=>{
 await paid();const f=endpoint();assert.equal((await f.run()).status,200);
 assert.equal((await resolution()).state,'settled');const p=(await resolution()).plan;assert.equal(p.length,2);const e=p.find(e=>e.source.changeOrderId===co);
 assert.equal(e.source.paymentIntentId,'pi_fake');assert.equal(e.chargeId,'ch_fake');assert.equal(e.params.amount,1800);
 assert.equal((await f.run()).status,200);assert.equal(f.state.transfers.length,2);assert.equal((await steps()).length,2);
});
test('caller release includes reassignment funding identities and exact allocations',async()=>{
 await setupJob();await pg.query("insert into public.payment_reassignments(id,request_id,status,replacement_payment_id) values($1,$2,'applied',$3)",[reassignmentId,job,paymentId]);
 const f=endpoint();f.state.rows.payment_reassignment_funding_sources.push({id:fundingId,reassignment_id:reassignmentId,source_type:'base',stripe_payment_intent_id:'pi_funding',allocated_customer_amount:110,allocated_provider_amount:90});
 assert.equal((await f.run()).status,200);const e=(await resolution()).plan[0];assert.equal(e.source.fundingSourceId,fundingId);assert.equal(e.source.paymentIntentId,'pi_funding');assert.equal(e.params.amount,9000);
 assert.equal((await f.run()).status,200);assert.equal(f.state.transfers.length,1);
});
test('caller release divergent retry is rejected without an extra step or movement',async()=>{
 await setupJob();const f=endpoint();assert.equal((await f.run()).status,200);f.state.rows.payments[0].provider_net_amount=91;
 assert.equal((await f.run()).status,409);assert.equal(f.state.transfers.length,1);assert.equal((await steps()).length,1);
});
test('caller release genuinely zero financial amount reserves explicit empty plan',async()=>{
 await setupJob();const f=endpoint();f.state.rows.payments[0].provider_net_amount=0;
 assert.equal((await f.run()).status,200);assert.deepEqual((await resolution()).plan,[]);assert.equal(f.state.transfers.length,0);
 assert.equal((await f.run()).status,200);assert.equal(f.state.transfers.length,0);
});
test('caller customer_cancel open with no payment explicitly reserves [] and continues SQL lifecycle',async()=>{
 await setupJob('open');const f=endpoint('cancel');f.state.rows.payments=[];
 assert.equal((await f.run()).status,200);assert.deepEqual((await resolution()).plan,[]);
 assert.equal((await pg.query('select status from public.service_requests')).rows[0].status,'cancelled');assert.equal(f.state.refunds.length,0);
 assert.equal((await f.run()).status,200); // alreadyCancelled recovery uses the existing empty decision.
});
test('caller customer_cancel contracted declares refund, executes it once and closes lifecycle',async()=>{
 await setupJob('in_progress');const f=endpoint('cancel');const result=await f.run();assert.equal(result.status,200,JSON.stringify(result));
 const e=(await resolution()).plan[0];assert.equal(e.kind,'refund');assert.equal(e.direction,'to_customer');assert.equal(e.params.amount,9500);assert.equal(e.source.paymentIntentId,'pi_base');assert.equal(e.source.paymentId,paymentId);assert.equal(e.origin,'ch_base');assert.equal(e.destination,null);assert.equal(e.currency,'usd');
 assert.equal(f.state.refunds.length,1);assert.equal((await f.run()).status,200);assert.equal(f.state.refunds.length,1);
});
test('caller customer_cancel arrived declares both compensation and refund before any movement',async()=>{
 await setupJob('in_progress','arrived');const f=endpoint('cancel');assert.equal((await f.run()).status,200);
 const p=(await resolution()).plan;assert.equal(p.length,2);assert.equal(p.find(e=>e.kind==='transfer').params.amount,1200);assert.equal(p.find(e=>e.kind==='refund').params.amount,7650);
 const reservation=f.state.calls.find(([n])=>n==='reserve_job_financial_resolution');assert.equal(reservation[1].p_decision.plan.length,2);
 assert.equal(f.state.transfers.length,0);assert.equal(f.state.refunds.length,1);
});
test('caller customer_cancel working remains rejected by H1 without reserving',async()=>{
 await setupJob('in_progress','working');const f=endpoint('cancel');assert.equal((await f.run()).status,409);
 assert.equal(await resolution(),undefined);assert.equal(f.state.calls.length,0);assert.equal(f.state.refunds.length,0);
});
for(const kind of ['release','cancel'])test(`caller ${kind} preserves legacy NULL plan, owner and blocked state`,async()=>{
 await setupJob(kind==='release'?'completed':'open');const owner=kind==='release'?'automatic_release':'customer_cancel';
 await reserve(owner,{});const f=endpoint(kind);if(kind==='cancel')f.state.rows.payments=[];
 assert.equal((await f.run()).status,409);const r=await resolution();assert.equal(r.plan,null);assert.equal(r.state,'reconciliation_required');assert.equal(r.owner,owner);assert.deepEqual(r.decision,{});
 assert.equal((await steps()).length,0);assert.equal(f.state.transfers.length+f.state.refunds.length,0);
 assert.equal(f.state.intentReads.length,0); // Legacy state is detected before trying to rebuild sources.
});
test('caller cancellation retry after receipt failure recovers then rejects divergent plan',async()=>{
 await setupJob('in_progress');const f=endpoint('cancel');f.state.failReceipt=true;assert.equal((await f.run()).status,409);assert.equal(f.state.refunds.length,1);
 f.state.failReceipt=false;f.state.rows.payments[0].job_amount=90;assert.equal((await f.run()).status,409);assert.equal(f.state.refunds.length,1);
 f.state.rows.payments[0].job_amount=100;assert.equal((await f.run()).status,200);assert.equal(f.state.refunds.length,1);
});
test('caller open credit retry after payment projection and failed lifecycle retains its original refund plan',async()=>{
 await setupJob('open');await pg.query("insert into public.payment_reassignments(id,request_id,status,original_payment_id) values($1,$2,'available',$3)",[reassignmentId,job,paymentId]);
 const f=endpoint('cancel');f.state.failCancel=true;assert.equal((await f.run()).status,500);assert.equal(f.state.refunds.length,1);assert.equal(f.state.rows.payments[0].refunded_amount,100);
 const decision=(await resolution()).decision;f.state.failCancel=false;assert.equal((await f.run()).status,200);
 assert.deepEqual((await resolution()).decision,decision);assert.equal(f.state.refunds.length,1);
});
test('caller reassigned cancellation retry excludes only its own confirmed refund ledger projections',async()=>{
 await setupJob('in_progress','arrived');await pg.query("insert into public.payment_reassignments(id,request_id,status,replacement_payment_id) values($1,$2,'applied',$3)",[reassignmentId,job,paymentId]);
 const f=endpoint('cancel');f.state.rows.payment_reassignment_funding_sources.push({id:fundingId,payment_id:paymentId,source_type:'base',stripe_payment_intent_id:'pi_funding',allocated_customer_amount:110,allocated_provider_amount:90,transferred_at:null});
 f.state.failCancel=true;assert.equal((await f.run()).status,500);assert.equal(f.state.refunds.length,1);assert.equal(f.state.transfers.length,0);assert.equal(f.state.rows.payment_reassignment_source_refunds.length,1);
 const decision=(await resolution()).decision;f.state.failCancel=false;assert.equal((await f.run()).status,200);assert.deepEqual((await resolution()).decision,decision);assert.equal(f.state.refunds.length,1);assert.equal(f.state.transfers.length,0);
});

test('caller release validates the entire CO plan before moving even the base payment',async()=>{
 await paid();const f=endpoint();f.state.invalidIntent='pi_fake';assert.equal((await f.run()).status,409);
 assert.equal(await resolution(),undefined);assert.equal(f.state.transfers.length,0);
});
test('caller release retry after local payment save failure uses durable receipt, not a new transfer',async()=>{
 await setupJob();const f=endpoint();f.state.failPaymentSave=true;assert.equal((await f.run()).status,500);assert.equal(f.state.transfers.length,1);
 f.state.failPaymentSave=false;assert.equal((await f.run()).status,200);assert.equal(f.state.transfers.length,1);
});
test('caller cancellation allocates refunds newest first and awards only from retained oldest funds',async()=>{
 await setupJob('in_progress','arrived');await pg.query("insert into public.payment_reassignments(id,request_id,status,replacement_payment_id) values($1,$2,'applied',$3)",[reassignmentId,job,paymentId]);
 const f=endpoint('cancel');
 f.state.rows.payment_reassignment_funding_sources.push(
  {id:fundingId,payment_id:paymentId,source_type:'base',stripe_payment_intent_id:'pi_old',allocated_customer_amount:60,allocated_provider_amount:45,transferred_at:null,created_at:'2020-01-01'},
  {id:fundingId.replace(/12$/,'13'),payment_id:paymentId,source_type:'base',stripe_payment_intent_id:'pi_new',allocated_customer_amount:50,allocated_provider_amount:45,transferred_at:null,created_at:'2020-01-02'});
 f.state.failCancel=true;assert.equal((await f.run()).status,500);
 const p=(await resolution()).plan;assert.equal(p.length,3);
 assert.equal(p.find(e=>e.kind==='transfer').source.paymentIntentId,'pi_old');assert.equal(p.find(e=>e.kind==='transfer').params.amount,1200);
 assert.equal(p.find(e=>e.kind==='refund'&&e.source.paymentIntentId==='pi_new').params.amount,5000);
 assert.equal(p.find(e=>e.kind==='refund'&&e.source.paymentIntentId==='pi_old').params.amount,2650);
 f.state.failCancel=false;assert.equal((await f.run()).status,200);assert.equal(f.state.transfers.length,0);assert.equal(f.state.refunds.length,2);
});
test('caller open job with unexplained payment refuses an empty financial plan',async()=>{
 await setupJob('open');const f=endpoint('cancel');assert.equal((await f.run()).status,409);
 assert.equal(await resolution(),undefined);assert.equal(f.state.refunds.length,0);
});
test('caller customer_cancel with paid CO remains blocked for admin reconciliation',async()=>{
 await pg.exec("delete from public.change_orders; update public.service_requests set job_stage='arrived'");
 await pg.query("insert into public.change_orders(id,request_id,customer_id,provider_id,original_amount,additional_amount,new_total_amount,status) values($1,$2,$3,$4,50,20,70,'accepted')",[co,job,customer,provider]);await paid(false);
 const f=endpoint('cancel');assert.equal((await f.run()).status,409);assert.equal(await resolution(),undefined);assert.equal(f.state.transfers.length+f.state.refunds.length,0);
});
test('caller cancellation missing refund ledger save recovers without another refund',async()=>{
 await setupJob('open');await pg.query("insert into public.payment_reassignments(id,request_id,status,original_payment_id) values($1,$2,'available',$3)",[reassignmentId,job,paymentId]);
 const f=endpoint('cancel');f.state.rows.payment_reassignment_funding_sources.push({id:fundingId,payment_id:paymentId,source_type:'base',stripe_payment_intent_id:'pi_funding',allocated_customer_amount:110,allocated_provider_amount:90,transferred_at:null});
 f.state.failLedger=true;assert.equal((await f.run()).status,409);assert.equal(f.state.refunds.length,1);
 f.state.failLedger=false;assert.equal((await f.run()).status,200);assert.equal(f.state.refunds.length,1);assert.equal(f.state.rows.payment_reassignment_source_refunds.length,1);
});
test('caller cancellation does not trust a mismatched projection even with a matching receipt id',async()=>{
 await setupJob('open');await pg.query("insert into public.payment_reassignments(id,request_id,status,original_payment_id) values($1,$2,'available',$3)",[reassignmentId,job,paymentId]);
 const f=endpoint('cancel');f.state.rows.payment_reassignment_funding_sources.push({id:fundingId,payment_id:paymentId,source_type:'base',stripe_payment_intent_id:'pi_funding',allocated_customer_amount:110,allocated_provider_amount:90,transferred_at:null});
 f.state.failCancel=true;assert.equal((await f.run()).status,500);f.state.rows.payment_reassignment_source_refunds[0].refunded_amount=1;
 f.state.failCancel=false;assert.equal((await f.run()).status,409);assert.equal(f.state.refunds.length,1);
});
test('caller legacy reservation with historical receipt keeps receipt and ownership untouched',async()=>{
 await setupJob('open');await reserve('customer_cancel',{});
 await pg.query("insert into public.job_financial_steps(request_id,kind,charge_id,params,receipt,confirmed_at) values($1,'refund','ch_historical','{}',$2,now())",[job,JSON.stringify({id:'re_historical',amount:100})]);
 const before=await steps();const f=endpoint('cancel');f.state.rows.payments=[];
 assert.equal((await f.run()).status,409);assert.deepEqual(await steps(),before);assert.equal((await resolution()).owner,'customer_cancel');assert.equal(f.state.refunds.length,0);
});

test('read-only recovery RPC enforces service role and owner, never exposes direct table access or creates a reservation',async()=>{
 await setupJob('open');
 for(const role of ['anon','authenticated']){
  await pg.exec('set role '+role);
  await assert.rejects(call('read_job_financial_resolution',[job,'customer_cancel']),/permission denied/);
  await pg.exec('reset role');
 }
 await pg.exec('set role service_role');
 await assert.rejects(pg.query('select * from public.job_financial_resolutions'),/permission denied/);
 await assert.rejects(pg.query('select * from public.job_financial_steps'),/permission denied/);
 assert.deepEqual(await call('read_job_financial_resolution',[job,'customer_cancel']),{found:false});
 await pg.exec('reset role');assert.equal(await resolution(),undefined);
 await reserve('customer_cancel',{plan:[]});
 const before=await resolution();const f=endpoint('cancel');
 assert.ok((await f.db.rpc('read_job_financial_resolution',{p_request_id:job,p_owner:'automatic_release'})).error);
 assert.ok((await f.db.rpc('read_job_financial_resolution',{p_request_id:job,p_owner:'customer_cancel'})).data.found);
 assert.deepEqual(await resolution(),before);
});

test('caller release cannot disguise an unknown amount as a zero-money plan',async()=>{
 await setupJob();const f=endpoint();f.state.rows.payments[0].provider_net_amount=null;
 assert.equal((await f.run()).status,400);assert.equal(await resolution(),undefined);assert.equal(f.state.transfers.length,0);
});

const historicalBase=f=>Object.assign(f.state.rows.payments[0],{status:'paid_out',released_at:'2026-09-24T00:00:00Z',stripe_transfer_id:'tr_historical'});
test('cron releases only pending CO when base was historically paid out',async()=>{
 await paid();const f=endpoint();historicalBase(f);const before=structuredClone(f.state.rows.payments[0]);
 const result=await f.cron();assert.equal(result.status,200);assert.equal(result.body.checked,1);assert.equal(result.body.results[0].success,true);
 assert.equal(result.body.pendingOriginalPayments,0);assert.equal(result.body.pendingChangeOrders,1);
 const plan=(await resolution()).plan;assert.equal(plan.length,1);assert.equal(plan[0].source.changeOrderId,co);
 assert.equal(f.state.transfers.length,1);assert.equal(f.state.transfers[0].source_transaction,'ch_fake');
 assert.ok(!f.state.intentReads.includes('pi_base'));assert.equal(f.state.rows.payments[0].stripe_transfer_id,before.stripe_transfer_id);assert.equal(f.state.rows.payments[0].released_at,before.released_at);
 assert.equal((await f.run()).status,200);assert.equal(f.state.transfers.length,1);
});
test('historical base and CO are excluded from a new plan',async()=>{
 await paid();await pg.exec("update public.change_orders set stripe_transfer_id='tr_old_co',released_at=now()");
 const f=endpoint();historicalBase(f);assert.equal((await f.run()).status,200);
 assert.deepEqual((await resolution()).plan,[]);assert.equal(f.state.transfers.length,0);
});
for(const field of ['released_at','stripe_transfer_id'])test('partial historical base marker blocks: '+field,async()=>{
 await paid();const f=endpoint();historicalBase(f);f.state.rows.payments[0][field]=null;
 assert.equal((await f.run()).status,409);assert.equal(f.state.transfers.length,0);assert.equal(await resolution(),undefined);
});
test('historical paid base in an unconfirmed existing plan blocks without rewriting it',async()=>{
 await paid();const f=endpoint();f.state.failTransferCharge='ch_base';assert.equal((await f.run()).status,500);
 historicalBase(f);const before=await resolution(),beforeSteps=await steps(),count=f.state.transfers.length;
 f.state.failTransferCharge=null;assert.equal((await f.run()).status,409);
 assert.deepEqual(await resolution(),before);assert.deepEqual(await steps(),beforeSteps);assert.equal(f.state.transfers.length,count);
});
test('old explicit transfer_group plan stays immutable and blocked',async()=>{
 await setupJob();const f=endpoint();f.state.failTransferCharge='ch_base';assert.equal((await f.run()).status,500);
 const r=await resolution();r.plan[0].params.transfer_group='relydo_request_'+job;r.decision.plan=r.plan;
 await pg.query('update public.job_financial_resolutions set plan=$1,decision=$2 where request_id=$3',[JSON.stringify(r.plan),JSON.stringify(r.decision),job]);
 const before=await resolution();f.state.failTransferCharge=null;assert.equal((await f.run()).status,409);
 assert.deepEqual(await resolution(),before);assert.equal(f.state.transfers.length,0);
});
test('CO receipt survives partial release failure; exact retry creates only missing base transfer',async()=>{
 await paid();const f=endpoint();f.state.failTransferCharge='ch_base';assert.equal((await f.run()).status,500);
 assert.equal(f.state.transfers.length,1);const decision=(await resolution()).decision;
 f.state.failTransferCharge=null;assert.equal((await f.run()).status,200);assert.equal(f.state.transfers.length,2);assert.deepEqual((await resolution()).decision,decision);
});
test('inherited-group legacy transfer blocks a new transfer',async()=>{
 await setupJob();const f=endpoint();f.state.transfers.push({id:'tr_legacy',source_transaction:'ch_base',transfer_group:'group_pi_base',metadata:{}});
 assert.equal((await f.run()).status,409);assert.equal(f.state.transfers.length,1);
});
test('incomplete transfer listing fails closed',async()=>{
 await setupJob();const f=endpoint();f.state.moreTransfers=true;
 assert.equal((await f.run()).status,409);assert.equal(f.state.transfers.length,0);
});
test('historical reassignment funding is excluded while pending CO is released',async()=>{
 await pg.exec('delete from public.change_orders');
 await pg.query("insert into public.payment_reassignments(id,request_id,status,replacement_payment_id) values($1,$2,'applied',$3)",[reassignmentId,job,paymentId]);
 await pg.query("insert into public.change_orders(id,request_id,customer_id,provider_id,original_amount,additional_amount,new_total_amount,status) values($1,$2,$3,$4,50,20,70,'accepted')",[co,job,customer,provider]);await paid();
 const f=endpoint();historicalBase(f);f.state.rows.payment_reassignment_funding_sources.push({id:fundingId,reassignment_id:reassignmentId,source_type:'base',stripe_payment_intent_id:'pi_funding',allocated_provider_amount:90,stripe_transfer_id:'tr_historical',transferred_at:'2026-09-24T00:00:00Z'});
 assert.equal((await f.run()).status,200);assert.equal((await resolution()).plan.length,1);assert.equal(f.state.transfers.length,1);assert.equal(f.state.transfers[0].source_transaction,'ch_fake');
});

test('missing charge group uses an unfiltered, fail-closed recovery lookup',async()=>{
 await setupJob();const f=endpoint();f.state.noChargeGroup=true;f.state.failReceipt=true;
 assert.equal((await f.run()).status,409);assert.equal(f.state.transfers.length,1);
 f.state.failReceipt=false;assert.equal((await f.run()).status,200);assert.equal(f.state.transfers.length,1);
});
test('charge lookup failure never creates a transfer',async()=>{
 await setupJob();const f=endpoint();f.state.failChargeRead=true;
 assert.equal((await f.run()).status,500);assert.equal(f.state.transfers.length,0);
});

test('paid_out without release markers requires reconciliation',async()=>{
 await paid();const f=endpoint();f.state.rows.payments[0].status='paid_out';
 assert.equal((await f.run()).status,409);assert.equal(f.state.transfers.length,0);assert.equal(await resolution(),undefined);
});

test('released reassignment with missing source markers blocks',async()=>{
 await setupJob();await pg.query("insert into public.payment_reassignments(id,request_id,status,replacement_payment_id) values($1,$2,'applied',$3)",[reassignmentId,job,paymentId]);
 const f=endpoint();historicalBase(f);f.state.rows.payment_reassignment_funding_sources.push({id:fundingId,reassignment_id:reassignmentId,source_type:'base',stripe_payment_intent_id:'pi_funding',allocated_provider_amount:90});
 assert.equal((await f.run()).status,409);assert.equal(f.state.transfers.length,0);assert.equal(await resolution(),undefined);
});

for(const amount of [1,5250])test(`stale paid CO with Stripe refund ${amount} blocks before any reservation or transfer`,async()=>{
 await paid();const f=endpoint();f.state.refundedCharges={ch_fake:amount};
 assert.equal((await f.run()).status,409);assert.equal(f.state.transfers.length,0);assert.equal(await resolution(),undefined);
 historicalBase(f);const cron=await f.cron();assert.equal(cron.body.results[0].success,false);
 assert.equal(f.state.transfers.length,0);assert.equal(await resolution(),undefined);
});

for(const defect of ['pending','pagination','read_failure'])test('CO refund observation fails closed: '+defect,async()=>{
 await paid();const f=endpoint();
 if(defect==='pending')f.state.refunds.push({id:'re_pending',charge:'ch_fake',status:'pending',amount:100});
 if(defect==='pagination')f.state.moreRefunds=true;
 if(defect==='read_failure')f.stripe.refunds.list=async()=>{throw Error('unavailable');};
 assert.ok([409,500].includes((await f.run()).status));assert.equal(f.state.transfers.length,0);assert.equal(await resolution(),undefined);
});

test('refund appearing after preflight blocks at the guard before transfer creation',async()=>{
 await paid();const f=endpoint();let reads=0;const read=f.stripe.refunds.list;
 f.stripe.refunds.list=async args=>{if(args.charge==='ch_fake'&&++reads>1)return {data:[{status:'pending'}],has_more:false};return read(args);};
 assert.equal((await f.run()).status,409);assert.equal(f.state.transfers.length,0);
});

test('persisted CO refund is excluded from cron and manual release cannot transfer it',async()=>{
 await paid();
 const claimId='00000000-0000-4000-8000-000000000020',owner='claim:'+claimId;
 await pg.query("insert into public.job_claims(id,request_id,status) values($1,$2,'reviewing')",[claimId,job]);
 const f=endpoint();historicalBase(f);
 const plan=await helperModule.exports.financialPlan(f.stripe,[{key:'co:'+co,paymentIntentId:'pi_fake',refund:{
  payment_intent:'pi_fake',amount:100,metadata:{request_id:job,change_order_id:co},
 }}]);
 await reserve(owner,{action:'partial',providerAwardAmount:0,customerRefundAmount:1,plan});
 const e=plan[0];const step=await call('reserve_job_financial_step',[job,owner,'refund',e.chargeId,JSON.stringify(e.params)]);
 await call('record_job_financial_step',[step.id,owner,JSON.stringify({id:'re_confirmed',status:'succeeded',amount:100,
  currency:e.currency,kind:e.kind,charge_id:e.chargeId,direction:e.direction,origin:e.origin,destination:e.destination,source:e.source})]);
 assert.equal((await f.cron()).body.checked,0);assert.equal((await f.run()).status,409);
 assert.equal(f.state.transfers.length,0);assert.equal((await resolution()).owner,owner);
});

test('P06 disabled scheduler performs no writes',async()=>{
 const f=endpoint('release','');assert.equal((await f.cron()).status,503);
 assert.equal(f.state.writes.length+f.state.intentReads.length,0);
});
test('P06 inconsistent base never transfers or reports success',async()=>{
 await paid();
 for(const patch of [{paid_at:null},{refunded_amount:1},{refunded_amount:null},{status:'cancelled'},
   {refunded_at:'2025-01-01'},{cancellation_processed_at:'2025-01-01'},{stripe_transfer_id:'tr_partial'}]){
   const f=endpoint();Object.assign(f.state.rows.payments[0],patch);
   assert.equal((await f.run()).status,409);assert.equal((await f.cron()).body.checked,0);
   assert.equal(f.state.transfers.length,0);
 }
});
test('P06 cron reports failure on Stripe evidence mismatch',async()=>{
 await paid();
 for(const patch of [{received:10999},{refundedCharges:{ch_base:1}}]){
   const f=endpoint();Object.assign(f.state,patch);
   const res=await f.cron();assert.equal(res.status,500);assert.equal(res.body.success,false);
   assert.equal(res.body.failed,1);assert.equal(f.state.transfers.length,0);
 }
});
test('P06 ineligible jobs cannot starve a later payment across pages',async()=>{
 await setupJob();const f=endpoint(),p=f.state.rows.payments[0];
 for(let i=0;i<55;i++)f.state.rows.payments.push({...p,id:'!'+i,request_id:'other-'+i});
 const res=await f.cron();assert.equal(res.body.pendingOriginalPayments,56);
 assert.equal(res.body.succeeded,1);assert.equal(f.state.transfers.length,1);
});

test('P06 reassigned source with insufficient cash cannot fund a release',async()=>{
 await setupJob();
 await pg.query("insert into public.payment_reassignments(id,request_id,status,replacement_payment_id) values($1,$2,'applied',$3)",[reassignmentId,job,paymentId]);
 const f=endpoint();f.state.received=8999;
 f.state.rows.payment_reassignment_funding_sources.push({id:fundingId,reassignment_id:reassignmentId,source_type:'base',stripe_payment_intent_id:'pi_funding',allocated_customer_amount:110,allocated_provider_amount:90});
 assert.equal((await f.run()).status,409);assert.equal(f.state.transfers.length,0);
});

async function heldCase(stage='arrived') {
 await setupJob('in_progress',stage);
 const f=versionedCancellation();
 const summary=(await f.run({preview:true})).body.summary;
 assert.equal((await f.run({summary})).status,200);
 const worker=endpoint('release');
 worker.state.rows.payments=[];
 worker.state.refunds=f.state.refunds;
 worker.state.charge={paid:true,captured:true,disputed:false,currency:'usd',payment_intent:'pi_base',amount_captured:10500};
 const amount=f.state.refunds[0].amount;
 const original=worker.stripe.charges.retrieve;
 worker.stripe.charges.retrieve=async id=>({...await original(id),amount_refunded:amount});
 return worker;
}
// Advance only the in-memory fixture, keeping the 36-hour interval intact.
async function mature() {
 await pg.exec("update payments set cancellation_processed_at=now()-interval '37 hours'; update job_financial_resolutions set compensation_due_at=(select cancellation_processed_at+interval '36 hours' from payments)");
}
for(const [stage,amount] of [['on_the_way',800],['arrived',1600]]) {
 test('P07-02 '+stage+' refund immediately, reserve transfer only after 36h, replay safe',async()=>{
  const w=await heldCase(stage);
  assert.equal((await pg.query("select compensation_due_at-cancellation_processed_at=interval '36 hours' ok from payments join job_financial_resolutions using(request_id)")).rows[0].ok,true);
  assert.equal((await w.cron()).body.checked,0);
  const entry=(await resolution()).plan.find(e=>e.kind==='transfer');
  await assert.rejects(call('reserve_job_financial_step',[job,'customer_cancel','transfer',entry.chargeId,JSON.stringify(entry.params)]),/COMPENSATION_NOT_DUE/);
  assert.equal((await steps()).length,1);
  await mature();
  const done=await w.cron();
  assert.equal(done.body.succeeded,1,JSON.stringify(done));
  assert.equal(w.state.transfers[0].amount,amount);
  assert.equal((await resolution()).state,'settled');
  assert.equal((await w.cron()).body.checked,0);
  assert.equal(w.state.transfers.length,1);
  assert.equal(w.state.refunds.length,1);
 });
}
test('P07-02 lost receipt recovered by original step without second transfer',async()=>{
 const w=await heldCase();await mature();w.state.failReceipt=true;
 assert.equal((await w.cron()).body.failed,1);
 assert.equal(w.state.transfers.length,1);
 w.state.failReceipt=false;
 assert.equal((await w.cron()).body.succeeded,1);
 assert.equal(w.state.transfers.length,1);
 assert.equal((await resolution()).state,'settled');
});
test('P07-02 dispute blocks deferred dispatch and first attempt clock',async()=>{
 const w=await heldCase();await mature();w.state.charge.disputed=true;
 assert.equal((await w.cron()).body.failed,1);
 assert.equal((await steps()).length,1);assert.equal(w.state.transfers.length,0);
});

test('P07-02 uncertain transfer older than 20 hours cannot be sent again',async()=>{
 const w=await heldCase();await mature();
 w.state.failTransferCharge='ch_base';
 assert.equal((await w.cron()).body.failed,1);
 await pg.exec("update job_financial_steps set created_at=now()-interval '21 hours' where kind='transfer'");
 w.state.failTransferCharge=null;
 assert.equal((await w.cron()).body.failed,1);
 assert.equal(w.state.transfers.length,0);
 assert.equal((await resolution()).state,'executing');
});
test('P07-02 legacy pair reconciles atomically from receipts only, repeat is harmless',async()=>{
 const sql=fs.readFileSync('supabase/p07_02_reconcile_c10_c11.sql','utf8');
 const fixtures=[];
 for(const [stage,target] of [['on_the_way','7b69ce17-7ff3-40a2-8ba6-e1bb02824dc9'],['arrived','5a221ce8-0447-482a-8a5f-bd76db8a6826']]){
  await pg.exec('truncate job_financial_steps,job_financial_resolutions,service_requests cascade');
  await pg.query("insert into service_requests(id,customer_id,preferred_provider_id,status) values($1,$2,$3,'open')",[job,customer,provider]);
  const w=await heldCase(stage);await mature();
  assert.equal((await w.cron()).body.succeeded,1);
  await pg.exec("update job_financial_resolutions set state='executing',compensation_due_at=null,decision=decision-'cancellation36'; update payments set currency='usd',provider_payment_id='pi_base',customer_total_amount=105");
  for(const table of ['service_requests','payments','job_financial_resolutions','job_financial_steps']){
   const rows=(await pg.query('select to_jsonb(x) row from '+table+' x')).rows;
   for(const {row} of rows){
    const suffix=target.slice(0,4);
    const value=JSON.stringify(row).replaceAll(job,target).replaceAll(paymentId,target).replace(/(pi_base|ch_base|tr_1|re_1)/g,'$1'+suffix);
    fixtures.push([table,value]);
   }
  }
 }
 await pg.exec('truncate job_financial_steps,job_financial_resolutions,service_requests,payments cascade');
 for(const [table,value] of fixtures)await pg.query('insert into '+table+' select * from jsonb_populate_record(null::'+table+',$1)',[value]);
 await pg.exec("update payments set refunded_amount=91 where cancellation_stage='on_the_way'");
 await assert.rejects(pg.exec(sql),/UNEXPECTED_CANCELLATION/);
 await pg.exec('rollback');
 assert.equal((await pg.query("select count(*)::int n from job_financial_resolutions where state='executing'")).rows[0].n,2);
 await pg.exec("update payments set refunded_amount=90 where cancellation_stage='on_the_way'");
 await pg.exec(sql);await pg.exec(sql);
 assert.equal((await pg.query("select count(*)::int n from job_financial_resolutions where state='settled'")).rows[0].n,2);
});

test('P07-02 additional refund after cancellation blocks transfer',async()=>{
 const w=await heldCase();await mature();
 w.state.refunds.push({...w.state.refunds[0],id:'re_unexpected',amount:1});
 const original=w.stripe.charges.retrieve;
 w.stripe.charges.retrieve=async id=>({...await original(id),amount_refunded:8001});
 assert.equal((await w.cron()).body.failed,1);
 assert.equal(w.state.transfers.length,0);
});
test('P07-02 failed settlement is recovered from the two receipts alone',async()=>{
 const w=await heldCase();await mature();
 const original=w.db.rpc;
 w.db.rpc=async(name,args)=>name==='settle_job_financial_resolution'?{error:{message:'interrupted'}}:original(name,args);
 assert.equal((await w.cron()).body.failed,1);
 assert.equal((await resolution()).state,'executing');
 w.db.rpc=original;
 assert.equal((await w.cron()).body.succeeded,1);
 assert.equal(w.state.transfers.length,1);
 assert.equal((await resolution()).state,'settled');
});

test('P07-02 manual release cannot bypass hold or mismatched Connect account',async()=>{
 const w=await heldCase();
 assert.notEqual((await w.run()).status,200);
 await mature();
 await pg.exec("update provider_profiles set stripe_account_id='acct_other'");
 try {
  assert.notEqual((await w.run()).status,200);
  assert.equal(w.state.transfers.length,0);
 } finally {await pg.exec("update provider_profiles set stripe_account_id='acct_fake'");}
 assert.equal((await w.run()).status,200);
 assert.equal(w.state.transfers.length,1);
 assert.equal((await resolution()).state,'settled');
});
test('P07-02 manual and scheduled overlap share one persisted Stripe key',async()=>{
 const w=await heldCase();await mature();
 const keys=[],create=w.stripe.transfers.create;
 let unblock;
 const barrier=new Promise(resolve=>{unblock=resolve;});
 let started;
 const first=new Promise(resolve=>{started=resolve;});
 w.stripe.transfers.create=async(params,options)=>{
  keys.push(options.idempotencyKey);
  if(keys.length===1){started();await barrier;return create(params);}
  throw Error('idempotency key in use');
 };
 const manual=w.run();
 await Promise.race([first,manual.then(()=>{throw Error('manual failed before transfer');})]);
 try {assert.equal((await w.cron()).body.failed,1);} finally {unblock();}
 assert.equal((await manual).status,200);
 const transfer=(await steps()).find(s=>s.kind==='transfer');
 assert.deepEqual(keys,Array(2).fill('relydo_financial_step_'+transfer.id));
 assert.equal(w.state.transfers.length,1);
 assert.equal((await resolution()).state,'settled');
});
test('P07-02 release plan RPC and trigger helpers deny application roles',async()=>{
 for(const role of ['anon','authenticated']){
  for(const fn of ['due_cancelled_compensations(uuid)','guard_compensation_step()','cancellation_ready(uuid)','project_cancelled_compensation()']){
   assert.equal((await pg.query("select has_function_privilege($1,$2,'execute') ok",[role,fn])).rows[0].ok,false);
  }
 }
});
