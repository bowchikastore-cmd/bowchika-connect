// Production wake-ups only. Meta credentials and customer data remain in the live app.
// A fixed HTTPS destination prevents the cron worker from forwarding secrets elsewhere.
export async function wake(env,fetcher=fetch){
  const secret=env.CAMPAIGN_WAKE_SECRET;
  if(!secret || secret.length<32)throw new Error("Missing scheduler credential");
  let result;
  for(let i=0;i<2;i++){
    const response=await fetcher("https://bowchika-connect.onrender.com/api/campaign-worker",{
      method:"POST",redirect:"error",
      headers:{Authorization:"Bearer "+secret,"X-Bowchika-Wake":"cloudflare","Content-Type":"application/json"},
      body:JSON.stringify({batchLimit:100}),
      signal:AbortSignal.timeout(150000)
    });
    if(!response.ok)throw new Error("Live scheduler endpoint returned "+response.status);
    const data=await response.json();
    if(data.ok!==true)throw new Error("Live scheduler endpoint rejected wake-up");
    result={disabled:data.disabled===true,processed:Number(data.processed)||0,dueCount:Number(data.dueCount)||0};
    if(result.disabled||!result.processed||!result.dueCount)break;
  }
  return result;
}
export default {
  fetch(){return new Response("Not found",{status:404});},
  async scheduled(_event,env,ctx){
    ctx.waitUntil(wake(env).then(result=>console.log("connect.live_wake",JSON.stringify(result))));
  }
};
