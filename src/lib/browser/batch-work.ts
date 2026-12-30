import type { BatchItem } from "@/components/mail-console";
import { collectionWarning, getBatchCheckReviewReasons } from "@/lib/check-result-presentation";

export type BatchWork = { items: BatchItem[]; serialInput: string; opinion: string };
export type SavedBatch = BatchWork & { savedAt: number; version: 1 };
export type BatchEnvelope = { revision:string; expires:number; iv:Uint8Array<ArrayBuffer>; cipher:ArrayBuffer };
export const shelfLife = 7*86_400_000;
export const isWork = (work:BatchWork) => Boolean(work.items.length || work.serialInput.trim() || work.opinion.trim());
export const isHeld = (row:BatchItem) => row.status === "sent" || Boolean(row.hold);
export const mayRetryLookup = (row:BatchItem) => !row.result && !row.document && !row.sendIdempotencyKey && !isHeld(row);

export function unpackRows(rows:BatchItem[], now:number) {
  const serials = new Set<string>();
  const ids = new Set<string>();
  return rows.map(row=>{
    if (!row.id || !/^LO\d+$/i.test(row.serial) || ids.has(row.id) || serials.has(row.serial.toUpperCase()) ||
      (row.result && row.result.serial!==row.serial) || (row.document && row.document.serial!==row.serial))
      throw new Error("저장 작업의 시리얼이나 문서가 일치하지 않습니다.");
    ids.add(row.id);serials.add(row.serial.toUpperCase());
    const item={...row};
    if(item.result)item.result={...item.result,restoredAt:new Date(now).toISOString()};
    const active = item.status !== "sent";
    if(item.status==="sending" || (item.status!=="sent" && item.sendIdempotencyKey && !item.sendRecipients)) {
      item.status="failed";
      item.hold="발송 결과 미확정 · 발송 이력과 기존 티켓을 확인하세요.";
    }
    if(item.documentPending && !item.document) {
      item.hold="문서 생성 도중 중단 · 문서함에서 생성 여부를 확인하세요.";
    }
    if(item.status==="checking"||item.status==="queued"){
      item.status="failed";item.error="조회 중단 · 다시 조회할 수 있습니다.";
    }
    if(item.document && !(Date.parse(item.document.expiresAt)>now)){
      if (active) item.hold="문서 기한 만료 · 최신 점검 후 다시 생성하세요.";
      item.document=null;
    }
    item.normal=Boolean(item.result && getBatchCheckReviewReasons(item.result).length===0 && !collectionWarning(item.result,now));
    // A review decision, frozen real-send mode, or a manual override is never a new approval.
    item.selected=Boolean(item.selected && item.normal && !isHeld(item) && !item.sendIdempotencyKey);
    if (item.hold) item.error=item.hold;
    return item;
  });
}

const encoder=new TextEncoder();
const storeName="work";

function transact(db:IDBDatabase,slot:string,edit?:(v:BatchEnvelope|undefined)=>BatchEnvelope|undefined) {
  return new Promise<BatchEnvelope|undefined>((resolve,reject)=>{
    const tx=db.transaction(storeName,edit?"readwrite":"readonly");
    const table=tx.objectStore(storeName), req=table.get(slot);
    let next:BatchEnvelope|undefined;
    let failure:unknown;
    req.onsuccess=()=>{
      try{
        next=req.result;
        if(edit) {
          next=edit(next);
          if (next) table.put(next,slot);else table.delete(slot);
        }
      }catch(e){failure=e;tx.abort();}
    };
    tx.oncomplete=()=>resolve(next);
    tx.onabort=()=>reject(failure??tx.error??new Error("저장 실패"));
  });
}

const dbOpen = () => new Promise<IDBDatabase>((resolve,reject)=>{
  const req=indexedDB.open("checkserver-batch-v1",1);
  req.onupgradeneeded=()=>req.result.createObjectStore(storeName);
  req.onsuccess=()=>resolve(req.result);
  req.onerror=()=>reject(req.error);
  req.onblocked=()=>reject(new Error("브라우저 저장소가 잠겼습니다."));
});

export async function loadLocalBatch(owner:string, access:string, demo:boolean, signal:AbortSignal) {
  // Synthetic data uses a separate, per-browser random key and never contacts the live API.
  const slot=demo?"demo:v1":"account:"+owner;
  let seed:Uint8Array<ArrayBuffer>;
  if (demo) {
    const id="check:demo:batch-key:v1";
    let material=localStorage.getItem(id);
    if(!material) {
      material=btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
      localStorage.setItem(id,material);
    }
    seed=Uint8Array.from(atob(material),c=>c.charCodeAt(0));
  } else {
    const response=await fetch("/api/user/batch-key",{cache:"no-store",signal,headers:{authorization:"Bearer "+access}});
    if(!response.ok)throw new Error("일괄 작업에 로그인 권한이 필요합니다.");
    const data=await response.json();
    if(data.owner!==owner || !data.material)throw new Error("저장 계정이 일치하지 않습니다.");
    seed=Uint8Array.from(atob(data.material),c=>c.charCodeAt(0));
  }
  const key=await crypto.subtle.importKey("raw",seed,"AES-GCM",false,["encrypt","decrypt"]);
  seed.fill(0);
  const db=await dbOpen();
  try {
    // Remove expired ciphertext, including drafts belonging to signed-out accounts.
    await new Promise<void>((resolve,reject)=>{
      const tx=db.transaction(storeName,"readwrite"),cur=tx.objectStore(storeName).openCursor();
      cur.onsuccess=()=>{const cursor=cur.result;if(cursor){if(!(cursor.value.expires>Date.now()))cursor.delete();cursor.continue();}};
      tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);
    });
    const stored=await transact(db,slot);
    let revision=stored?.revision;
    const aad=(rev:string,until:number)=>encoder.encode(JSON.stringify([slot,rev,until]));
    let saved:SavedBatch|null=null;
    if(stored){
      const clear=await crypto.subtle.decrypt({name:"AES-GCM",iv:stored.iv,additionalData:aad(stored.revision,stored.expires)},key,stored.cipher);
      const record=JSON.parse(new TextDecoder().decode(clear)) as SavedBatch;
      if(record.version!==1||!Array.isArray(record.items)||record.savedAt+shelfLife!==stored.expires) throw new Error("작업 형식 오류");
      saved={...record,items:unpackRows(record.items,Date.now())};
    }
    signal.throwIfAborted();
    return {
      saved, close:()=>db.close(),
      async store(work:BatchWork|null) {
        const time=Date.now(),expires=time+shelfLife;
        let entry:BatchEnvelope|undefined;
        if(work && isWork(work)){
          const rev=crypto.randomUUID(),iv=crypto.getRandomValues(new Uint8Array(12));
          const bytes=encoder.encode(JSON.stringify({version:1,savedAt:time,items:work.items,serialInput:work.serialInput,opinion:work.opinion},
            (key,value)=>/^(?:token|authorization|cookie|access_token|refresh_token|password|api[_-]?key|secret)$/i.test(key)?undefined:value));
          const cipher=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:aad(rev,expires)},key,bytes);
          entry={revision:rev,expires,iv,cipher};
        }
        signal.throwIfAborted();
        await transact(db,slot,current=>{
          if (current?.revision!==revision)throw new Error("DRAFT_CONFLICT");
          return entry;
        });
        revision=entry?.revision;
        return entry ? time : 0;
      },
    };
  } catch(cause){db.close();throw cause;}
}
