"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { isWork, loadLocalBatch, type BatchWork, type SavedBatch } from "@/lib/browser/batch-work";
import type { BatchItem } from "@/components/mail-console";

type Channel = Awaited<ReturnType<typeof loadLocalBatch>>;
type Stage = "waiting" | "found" | "ready" | "failed" | "conflict";
type Progress = { owner:string; stage:Stage; savedAt:number; writing:boolean; message:string; found?:SavedBatch };
const fresh = (owner:string):Progress=>({owner,stage:"waiting",savedAt:0,writing:false,message:""});
type Link = {channel:Channel; tail:Promise<unknown>; seq:number; work:BatchWork|null; conflict:boolean};

export function useBatchWork(owner:string, access:string, demo:boolean, active:boolean, work:BatchWork) {
  const [status,setStatus]=useState<Progress>(()=>fresh(""));
  const [opened,setOpened]=useState("");
  const [attempt,setAttempt]=useState(0);
  const token=useRef(access);
  const link=useRef<Link|null>(null);
  useEffect(()=>{token.current=access;},[access]);
  if (owner !== opened && (opened || active)) {
    setOpened(active ? owner : "");
    setStatus(fresh(""));
  }
  useEffect(()=>{
    if (!owner || owner!==opened) return;
    const controller=new AbortController();
    const {signal}=controller;
    void loadLocalBatch(owner,token.current,demo,signal).then(channel=>{
      if(signal.aborted){channel.close();return;}
      link.current={channel,tail:Promise.resolve(),seq:0,work:null,conflict:false};
      const found=channel.saved;
      setStatus(found ? {...fresh(owner),stage:"found",savedAt:found.savedAt,found} : {...fresh(owner),stage:"ready"});
    }).catch(()=>{
      if(!signal.aborted)setStatus({...fresh(owner),stage:"failed",message:"저장 작업을 열 수 없습니다. 로그인과 브라우저 저장소 사용 권한을 확인하세요."});
    });
    return ()=>{
      controller.abort();
      link.current?.channel.close();link.current=null;
    };
  },[owner,opened,attempt,demo]);

  const enqueue=useCallback((work:BatchWork|null)=>{
    const live=link.current;
    if (!live || live.conflict) return Promise.reject(new Error("작업을 저장할 수 없습니다."));
    const id=++live.seq;
    live.work=work;
    setStatus(prev=>({...prev,writing:true,message:""}));
    const job=live.tail.then(async()=>{
      if(link.current!==live || live.conflict)throw new Error("DRAFT_CONFLICT");
      const savedAt=await live.channel.store(work);
      if(link.current===live && id===live.seq)setStatus(prev=>({...prev,savedAt,writing:false,message:""}));
    });
    live.tail=job.catch(cause=>{
      if(link.current!==live)return;
      const conflict=cause instanceof Error && cause.message==="DRAFT_CONFLICT";
      if(conflict)live.conflict=true;
      if(id===live.seq||conflict)setStatus(prev=>({...prev,stage:conflict?"conflict":prev.stage,writing:false,
        message:conflict?"다른 창에서 작업이 변경되었습니다. 저장된 내용을 다시 불러오세요.":"브라우저에 저장하지 못했습니다. 저장 공간을 확인하고 다시 시도하세요."}));
    });
    return job;
  },[]);
  const visible=status.owner===owner?status:fresh(owner);
  const enabled=visible.stage==="ready" && !!owner;
  useEffect(()=>{
    if(!enabled || !link.current || (!link.current.work && !isWork(work)))return;
    void enqueue(work).catch(()=>{});
  },[enabled,work,enqueue]);
  useEffect(()=>{
    if(!visible.writing && !(visible.message && visible.stage==="ready"))return;
    function warn(e:BeforeUnloadEvent){e.preventDefault();e.returnValue=true;}
    window.addEventListener("beforeunload",warn);
    return ()=>window.removeEventListener("beforeunload",warn);
  },[visible.writing,visible.message,visible.stage]);

  async function checkpoint(id:string,patch:Partial<BatchItem>) {
    const latest=link.current?.work;
    if(!enabled || !latest || !latest.items.some(r=>r.id===id))throw new Error("작업 상태를 확인한 뒤 다시 시도하세요.");
    try {await enqueue({...latest,items:latest.items.map(item=>item.id===id?{...item,...patch}:item)});}
    catch {throw new Error("중복 처리를 막기 위해 저장이 끝날 때까지 작업을 중단했습니다.");}
  }

  return { ...visible,enabled,
    checkpoint,
    restore:()=>{setStatus(prev=>({...prev,stage:"ready",found:undefined,message:""}));},
    reset:async()=>{await enqueue(null);setStatus({...fresh(owner),stage:"ready"});},
    retry:()=>{setStatus(fresh(owner));setAttempt(i=>i+1);},
    save:()=>enqueue(work),
  };
}
