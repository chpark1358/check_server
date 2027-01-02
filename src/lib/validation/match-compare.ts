export type DirectorySample = {
  order: number; customer: "A" | "B"; mode: "baseline" | "candidate";
  state: "matched" | "missing" | "ambiguous" | "no-email";
  orgCount: number; recipientCount: number; firstObserved: boolean; earlyRead: boolean;
  clientMs: number; serverMs: number; accessMs: number; authMs: number; profileMs: number;
  claimsMs: number | null; oauthMs: number; orgMs: number; recipientMs: number | null;
  limitsMs: number; outsideMs: number;
};

type Run = {
  serials: string[];
  transport: (url: string, sequential: boolean) => Promise<Response>;
  progress: (completed: number) => void;
  candidateFirst?: boolean;
  signal: AbortSignal;
  pause?: () => Promise<void>;
};

export function pairedSerials(text: string) {
  const values = text.toUpperCase().split(/[\s,;]+/).filter(Boolean).map(x => x.replace(/^LO/, ""));
  if (values.length !== 2 || values[0] === values[1] || !values.every(s=>/^\d{8}$/.test(s))) return [];
  return values.map(v=>"LO"+v);
}

function readTimings(response: Response) {
  const values = new Map<string,number>();
  for (const segment of (response.headers.get("server-timing") ?? "").split(",")) {
    const part = /^([a-z_]+);dur=(\d+(?:\.\d+)?)(?:;|$)/.exec(segment.trim());
    if (part && Number.isFinite(Number(part[2]))) values.set(part[1], Number(part[2]));
  }
  for (const key of ["auth","auth_profile","server","org_lookup","org_limit","oauth_max"]) {
    if (!values.has(key)) throw Error("incomplete");
  }
  if (!values.has("profile_rls") && !values.has("profile")) throw Error("incomplete");
  return (key: string) => values.get(key);
}

// Keep organization/recipient identifiers inside this call only. Reports contain times and counts.
export async function compareDirectory(run: Run): Promise<DirectorySample[]> {
  const output: DirectorySample[] = [];
  const refs = new Map<string,string>();
  const orgs = new Set<string>();
  let revision = "";
  if (run.serials.length!==2 || run.serials[0]===run.serials[1] ||
      !run.serials.every(s=>/^LO\d{8}$/.test(s))) throw Error("bad pair");
  for(let n=0;n<16;n++) {
    run.signal.throwIfAborted();
    const index = [0,1,1,0,1,0,0,1][n%8];
    const sequential = (n%4===0 || n%4===2) !== Boolean(run.candidateFirst);
    const serial = run.serials[index];
    const params=new URLSearchParams({query:serial,serial,autoMatch:"true",includeUsers:"true"});
    const start=performance.now();
    const response=await run.transport("/api/zendesk/organizations?"+params, sequential);
    if (!response.ok) throw Error(response.status===429?"quota":"request");
    const r=await response.json();
    const elapsed = Math.round((performance.now()-start)*100)/100;
    run.signal.throwIfAborted();
    const ref=response.headers.get("x-match-revision");
    if(!ref||!r.ok||r.serial!==serial||!Array.isArray(r.organizations) ||(revision&&revision!==ref))throw Error("inconsistent");
    revision=ref;
    const get=readTimings(response);
    const org=r.matchedOrganization;
    if (org && (r.matchIssue || org.serial_conflict || org.matched_serial!==serial ||
      !Array.isArray(r.users) || !/^\d+$/.test(String(org.id)) || !r.organizations.some((o:{id:number})=>String(o.id)===String(org.id)))) throw Error("inconsistent");
    if (!org && (r.users!==undefined || get("user_lookup")!==undefined || get("user_limit")!==undefined)) throw Error("inconsistent");
    if (org && (get("user_lookup")===undefined || get("user_limit")===undefined)) throw Error("incomplete");
    const directory: Array<{id?:string;email?:string;match_score?:number;match_reason?:string}>=r.users||[];
    const count=directory.filter(v=>v.email).length;
    const state = org ? count ? "matched":"no-email" : r.matchIssue ? "ambiguous":"missing";
    const fingerprint = JSON.stringify([state,r.matchIssue,org?.id,org?.matched_serial,
      r.organizations.map((o:{id:number})=>String(o.id)).sort(),directory.map(v=>[v.id,v.email,v.match_score,v.match_reason])]);
    if (refs.has(serial) && refs.get(serial)!==fingerprint)throw Error("inconsistent");
    if (!refs.has(serial) && org && orgs.has(String(org.id)))throw Error("inconsistent");
    refs.set(serial,fingerprint);
    if(org)orgs.add(String(org.id));
    const wall=get("server")!;
    output.push({order:n+1,customer:index?"B":"A",mode:sequential?"baseline":"candidate",state,
      orgCount:r.organizations.length,recipientCount:count,
      firstObserved:response.headers.get("x-match-first-observed")==="1",earlyRead:get("profile_rls")!==undefined,
      clientMs:elapsed,serverMs:wall,accessMs:get("auth_profile")!,authMs:get("auth")!,
      profileMs:(get("profile_rls")??0)+(get("profile")??0),claimsMs:get("claims")??null,
      oauthMs:get("oauth_max")!,orgMs:get("org_lookup")!,recipientMs:get("user_lookup")??null,
      limitsMs:(get("org_limit")??0)+(get("user_limit")??0),outsideMs:Math.round((elapsed-wall)*100)/100});
    run.progress(output.length);
    if(n<15)await (run.pause?.()??new Promise(resolve=>setTimeout(resolve,500)));
  }
  return output;
}

export function summarizeDirectory(rows: DirectorySample[]) {
  const median = (values: number[]) => {
    const xs = values.slice().sort((a,b) => a-b);
    const mid = Math.floor(xs.length/2);
    if (!xs.length) return null;
    return Math.round(xs.length%2 ? xs[mid] : (xs[mid-1]+xs[mid])/2);
  };
  return (["A","B"] as const).map(customer=>{
    const all=rows.filter(row=>row.customer===customer);
    const mode=(key: DirectorySample["mode"])=>{
      const group=all.filter(row=>row.mode===key && !row.firstObserved);
      return {
        n:group.length,
        access:median(group.map(r=>r.accessMs)),
        client:median(group.map(r=>r.clientMs)),
        early:group.filter(r=>r.earlyRead).length,
      };
    };
    return {customer, state:all[0]?.state, recipients:all[0]?.recipientCount ?? 0,
      baseline:mode("baseline"),candidate:mode("candidate")};
  });
}
