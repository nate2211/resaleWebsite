/** Same-origin gateway. All main Browse marketplace acquisition lives in ScrapeWebsite. */
export const runtime = "edge";
export const dynamic = "force-dynamic";
const UPSTREAM = "https://scrapewebsite.pages.dev/api/marketplace-proxy";
const MAX_REQUEST = 512_000;
const MAX_RESPONSE = 8_000_000;
const VERSION = "3.2.0";
const token = () => (globalThis as typeof globalThis & {process?:{env?:Record<string,string|undefined>}}).process?.env?.MARKETPLACE_PROXY_TOKEN?.trim() || "";
const errorResponse = (error:string,status:number) => Response.json({ok:false,version:VERSION,service:"resalemasterlab-gateway",state:"unavailable",error,results:[],sources:[],hasMore:true},{status,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}});
async function readBounded(body:ReadableStream<Uint8Array>|null,max:number){
  if(!body)return "";
  const reader=body.getReader();const decoder=new TextDecoder();let result="",size=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>max)throw new Error("Body too large");result+=decoder.decode(value,{stream:true});}return result+decoder.decode();}
  finally{try{await reader.cancel();}catch{}reader.releaseLock();}
}
async function forward(request:Request,method:"GET"|"POST"){
  let body:string|undefined;
  if(method==="POST"){
    if(Number(request.headers.get("content-length"))>MAX_REQUEST)return errorResponse("Request too large",413);
    if(!(request.headers.get("content-type")||"").toLowerCase().includes("application/json"))return errorResponse("Expected application/json",415);
    try{body=await readBounded(request.body,MAX_REQUEST);JSON.parse(body);}catch{return errorResponse("Invalid or oversized JSON",400);}
  }
  const controller=new AbortController();const cancel=()=>controller.abort();const timer=setTimeout(cancel,90_000);
  if(request.signal.aborted)cancel();else request.signal.addEventListener("abort",cancel,{once:true});
  try{
    const secret=token();
    const upstream=await fetch(UPSTREAM,{method,body,signal:controller.signal,redirect:"manual",cache:"no-store",headers:{accept:"application/json",...(method==="POST"?{"content-type":"application/json"}:{}),...(secret?{authorization:`Bearer ${secret}`}:{})}});
    if(!upstream.headers.get("content-type")?.toLowerCase().includes("application/json"))return errorResponse(`ScrapeWebsite returned non-JSON (HTTP ${upstream.status}). Deploy its marketplace-proxy function first.`,502);
    const raw=await readBounded(upstream.body,MAX_RESPONSE);
    const payload=JSON.parse(raw);
    if(!payload||typeof payload!=="object"||Array.isArray(payload))return errorResponse("Invalid ScrapeWebsite response",502);
    if(upstream.status===401||upstream.status===403)return errorResponse("ScrapeWebsite rejected the gateway. Check MARKETPLACE_PROXY_TOKEN on both deployments.",502);
    if(upstream.ok&&(payload.service!=="scrapewebsite-marketplace-proxy"||payload.version!==VERSION))return errorResponse("ScrapeWebsite marketplace proxy version mismatch. Deploy V32 endpoint first.",502);
    const headers:Record<string,string>={"content-type":"application/json; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff","x-rml-market-search-version":VERSION,"x-rml-marketplace-upstream":"scrapewebsite.pages.dev"};
    const retryAfter=upstream.headers.get("retry-after");if(retryAfter)headers["retry-after"]=retryAfter;
    return new Response(raw,{status:upstream.status,headers});
  }catch{return errorResponse(controller.signal.aborted?"ScrapeWebsite request timed out or was cancelled. Retry the same page.":"ScrapeWebsite marketplace proxy is unavailable. Retry the same page.",controller.signal.aborted?504:502);}
  finally{clearTimeout(timer);request.signal.removeEventListener("abort",cancel);}
}
export async function GET(request:Request){return forward(request,"GET");}
export async function POST(request:Request){return forward(request,"POST");}
