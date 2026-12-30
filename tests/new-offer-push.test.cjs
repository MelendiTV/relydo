const test = require("node:test");
const assert = require("node:assert/strict");
const ts = require("typescript");
const fs = require("node:fs");

function harness({web = false, mobile = true, stale = false, webError = false, reject = false} = {}) {
  const pushes = [], messages = [];
  const tables = {
    profiles: {role:"provider"},
    provider_active_sessions: {session_id: stale ? "old" : "current"},
    offers: {id:"offer", request_id:"job", price:100, status:"pending"},
    service_requests: {id:"job", customer_id:"customer", title:"Sample"},
    push_subscriptions: web ? [{endpoint:"https://example.invalid", auth:"test", p256dh:"test"}] : [],
    mobile_push_tokens: mobile ? Array(2).fill({expo_push_token:"ExpoPushToken[test]"}) : [],
  };
  const db = {
    auth:{getUser:async()=>({data:{user:{id:"pro"}}})},
    from(name) {
      assert.ok(Object.hasOwn(tables,name),name);
      return {
        select(){return this},
        eq(key,value){
          if (name === "offers" && key === "professional_id") assert.equal(value,"pro");
          if (name === "push_subscriptions" || name === "mobile_push_tokens") {
            assert.deepEqual([key,value],["user_id","customer"]);
            return {data:tables[name]};
          }
          return this;
        },
        maybeSingle(){return {data:tables[name]}}
      };
    }
  };
  const modules = {
    "@supabase/supabase-js":{createClient:()=>db},
    "next/server":{NextResponse:Response},
    "web-push":{setVapidDetails(){},async sendNotification(_,payload){
      if(webError) throw {statusCode:503};
      pushes.push(JSON.parse(payload));
    }}
  };
  async function transport(url,options){
    assert.equal(url,"https://exp.host/--/api/v2/push/send");
    messages.push(...JSON.parse(options.body));
    return Response.json({data:[{status:reject?"error":"ok"}]});
  }
  function load(path){
    const js = ts.transpileModule(fs.readFileSync(path,"utf8"),{compilerOptions:{
      module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true
    }}).outputText;
    const exports = {};
    const env = {VAPID_SUBJECT:"test",NEXT_PUBLIC_VAPID_PUBLIC_KEY:"test",VAPID_PRIVATE_KEY:"test"};
    new Function("exports","require","process","fetch","console",js)(
      exports,k=>modules[k],{env},transport,{log(){},warn(){},error(){}}
    );
    return exports;
  }
  modules["../../../lib/serverNotifications"] = load("app/lib/serverNotifications.ts");
  const {POST} = load("app/api/push/new-offer/route.ts");
  const token = Buffer.from(JSON.stringify({session_id:"current"})).toString("base64url");
  const request = new Request("https://example.invalid",{method:"POST",
    headers:{authorization:"Bearer test."+token+".test"},body:JSON.stringify({offerId:"offer",customer_id:"other"})});
  return {pushes,messages,run:()=>POST(request)};
}

for(const [label,config] of Object.entries({
  mobile:{},web:{web:true,mobile:false},both:{web:true},none:{mobile:false},
  webFailure:{web:true,webError:true},revoked:{stale:true},expoRejected:{reject:true}
})){
  test(label,async()=>{
    const {run,pushes,messages}=harness(config);
    const response=await run();
    const body=await response.json();
    assert.equal(response.status,config.stale?409:config.reject?502:200,JSON.stringify(body));
    if(config.stale) assert.equal(body.code,"PROVIDER_SESSION_REPLACED");
    assert.equal(pushes.length,config.web&&!config.webError?1:0);
    assert.equal(messages.length,config.mobile===false||config.stale?0:1);
    if(messages.length){
      assert.equal(body.mobileAccepted,config.reject?0:1);
      assert.equal(messages[0].data.type,"new_offer_received");
      assert.equal(messages[0].data.requestId,"job");
      assert.equal(messages[0].data.url,"/mis-solicitudes/job");
    }
  });
}