/* eslint-disable @typescript-eslint/no-require-imports */
const {test}=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), vm=require('node:vm'), ts=require('typescript'), crypto=require('node:crypto');
const digest=x=>crypto.createHash('sha256').update(x).digest('hex');
const source=fs.readFileSync('app/api/checkout/route.ts','utf8');
const mocks=['platform','1:acct_one','2:acct_two'];
let index=0;
const code=ts.transpileModule(source.replace(/"[a-f0-9]{64}"/g,()=>JSON.stringify(digest(mocks[index++]))),
 {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
assert.equal(index,3);
for(const scenario of ['authorized','anonymous','finance_manager','customer','live','unknown','other platform','wrong link','disabled','error']){
 test('Stripe identity: '+scenario,async()=>{
  const exports={},calls=[];
  const stripe={balance:{retrieve:async()=>{calls.push('balance');return {livemode:scenario==='unknown'?null:scenario==='live',available:[1234567]};}},
   accounts:{retrieve:async id=>{
    calls.push(id||'platform');
    if(scenario==='error')throw Error('sensitive');
    return {id:id||(scenario==='other platform'?'other':'platform'),charges_enabled:true,payouts_enabled:true,
     capabilities:{transfers:scenario==='disabled'?'inactive':'active'}};
   }}};
  const db={from(){return {select(){return this;},eq(){return this;},order(){return this;},gt(){return {data:[]};},
   maybeSingle:async()=>({data:{role:scenario==='customer'?'customer':'admin',admin_role:scenario==='finance_manager'?scenario:'super_admin'}}),
   limit(){return {data:[{user_id:'1',stripe_account_id:'acct_one'},{user_id:'2',stripe_account_id:scenario==='wrong link'?'acct_one':'acct_two'}]};}};}};
  vm.runInNewContext(code,{exports,process:{env:{}},require(name){
   if(name==='node:crypto')return crypto;
   if(name==='next/server')return {NextResponse:{json:Response.json}};
   if(name==='stripe')return {default:class{constructor(){return stripe;}}};
   if(name==='@supabase/supabase-js')return {createClient:()=>db};
   if(name.endsWith('serverAuth'))return {getAuthenticatedUser:async()=>({user:scenario==='anonymous'?null:{id:'actor'}})};
   if(name.endsWith('serverNotifications')||name.endsWith('referralCheckout'))return {};
   throw Error(name);
  }});
  const response=await exports.GET({});
  const body=await response.json();
  assert.deepEqual(Object.keys(body).sort(),['approved','mode','platform','verified']);
  assert.equal(response.headers.get('cache-control'),'private, no-store');
  assert.equal(body.approved,scenario==='authorized');
  assert.equal(response.ok,body.approved);
  assert.doesNotMatch(JSON.stringify(body),/sensitive|1234567|acct_/);
  if(['anonymous','customer','finance_manager'].includes(scenario))assert.equal(calls.length,0);
  if(scenario==='authorized')assert.deepEqual(calls,['balance','platform','acct_one','acct_two']);
 });
}
