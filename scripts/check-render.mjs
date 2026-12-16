import assert from "node:assert/strict";
import { spawn } from "node:child_process";
if (!process.env.DATABASE_URL?.startsWith("postgresql://postgres:postgres@localhost:5432/bowchika_connect")) throw new Error("Requires local CI database");
const child = spawn("node_modules/.bin/react-router-serve",["./build/server/index.js"], {
  env:{...process.env,RENDER:"true",PORT:"3478",NODE_ENV:"production",WHATSAPP_EMERGENCY_STOP:"true"},
  stdio:"inherit"
});
const get = path => fetch("http://127.0.0.1:3478"+path,{redirect:"manual",signal:AbortSignal.timeout(5000)});
try {
  for(let i=0;i<60;i++){
    if(child.exitCode!==null) throw new Error("Server exited");
    if(await get("/health/ready").catch(()=>null))break;
    await new Promise(resolve=>setTimeout(resolve,250));
  }
  assert.deepEqual(await (await get("/health/ready")).json(),{ready:true,version:"connect-v2"});
  const home=await get("/");
  assert.equal(home.status,200);
  assert.match(await home.text(),/<html/i);
  assert.equal((await get("/api/campaign-worker")).status,404);
  // The browser uses the public HTTPS origin even behind a TLS-terminating proxy.
  // The permitted host must reach the authorization guard, while arbitrary
  // cross-origin mutations must be rejected by React Router first.
  const submit = origin => fetch("http://127.0.0.1:3478/api/campaign-worker.data", {
    method:"POST", redirect:"manual", headers:{origin,"content-type":"application/x-www-form-urlencoded"},
    body:"intent=probe", signal:AbortSignal.timeout(5000)
  });
  assert.equal((await submit("https://untrusted.example")).status,400);
  assert.equal((await submit("https://bowchika-connect.onrender.com")).status,404);
} finally {child.kill();}
