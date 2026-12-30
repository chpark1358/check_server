"use client";

import { useEffect, useRef, useState, type UIEvent } from "react";
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from "pdfjs-dist";
import { ArrowLeftRight, Columns2, Loader2, Minus, Plus, RotateCcw } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { choosePair, type ComparablePdf } from "@/lib/comparison-files";
import { formatKst } from "@/lib/check-comparison";

export type ComparisonData = {
  files: ComparablePdf[];
  selected?: string;
  serial: string;
  company: string;
  demo: boolean;
  limited: boolean;
  read: (doc: ComparablePdf, signal: AbortSignal) => Promise<ArrayBuffer>;
};

function PdfImage({ doc, read, side }: { doc: ComparablePdf; read: ComparisonData["read"]; side:string }) {
  const [pdf,setPdf] = useState<PDFDocumentProxy | null>(null);
  const [page,setPage] = useState(1);
  const [painted,setPainted] = useState(0);
  const [error,setError] = useState("");
  const ref = useRef<HTMLCanvasElement>(null);
  const [retry,setRetry] = useState(0);
  useEffect(()=>{
    const controller = new AbortController();
    let task: PDFDocumentLoadingTask | undefined;
    const signal = controller.signal;
    async function load() {
      const [engine, data] = await Promise.all([import("pdfjs-dist"),read(doc,signal)]);
      if(signal.aborted) return;
      if(data.byteLength > 32*1024*1024 || data.byteLength < 5) throw new Error("PDF size");
      const assets = new URL("/pdfjs/"+engine.version+"/",window.location.origin).href;
      engine.GlobalWorkerOptions.workerSrc = assets+"pdf.worker.min.mjs";
      task = engine.getDocument({data:new Uint8Array(data),enableXfa:false,
        cMapUrl:assets+"cmaps/",cMapPacked:true,standardFontDataUrl:assets+"standard_fonts/",wasmUrl:assets+"wasm/",
        maxImageSize:32_000_000,useSystemFonts:true});
      const handle = await task.promise;
      if(!signal.aborted) setPdf(handle);
    }
    void load().catch(()=>{if(!signal.aborted)setError("PDF를 열 수 없습니다. 보관 기한과 접근 권한을 확인하세요.");});
    return ()=>{controller.abort();void task?.destroy().catch(()=>{});};
  },[doc,read,retry]);

  useEffect(()=>{
    if (!pdf) return;
    let disposed=false;
    let rendering: {cancel:()=>void} | undefined;
    const canvas = ref.current;
    async function paint(handle:PDFDocumentProxy) {
      const sheet=await handle.getPage(page);
      if(disposed || !canvas) return;
      const base=sheet.getViewport({scale:1});
      const viewport=sheet.getViewport({scale:Math.min(1650/base.width,2450/base.height)});
      canvas.width=Math.ceil(viewport.width);
      canvas.height=Math.ceil(viewport.height);
      const job=sheet.render({canvas,viewport,background:"#ffffff"});
      rendering=job;
      await job.promise;
      if(!disposed) setPainted(page);
    }
    void paint(pdf).catch(()=>{if(!disposed)setError("이 페이지를 그릴 수 없습니다.");});
    return ()=>{disposed=true;rendering?.cancel();if(canvas){canvas.width=0;canvas.height=0;}};
  },[pdf,page]);

  const turn=(n:number)=>{setPage(n);setPainted(0)};
  return <div className="proof-image">
    {error ? <div role="alert" className="proof-status"><p>{error}</p>
      <button type="button" onClick={()=>{setPdf(null);setError("");turn(1);setRetry(n=>n+1)}}>다시 읽기</button></div> : <>
      {pdf && pdf.numPages>1 && <div className="proof-pages">
        <button type="button" aria-label={side+" 이전 페이지"} disabled={page===1} onClick={()=>turn(page-1)}>이전</button>
        <span>{page} / {pdf.numPages}</span>
        <button type="button" aria-label={side+" 다음 페이지"} disabled={page===pdf.numPages} onClick={()=>turn(page+1)}>다음</button>
      </div>}
      {painted!==page && <p role="status" className="proof-status"><Loader2 size={18} className="animate-spin motion-reduce:animate-none"/>문서를 불러오는 중</p>}
      <canvas ref={ref} role="img" data-ready={painted===page} aria-label={side+" "+formatKst(doc.createdAt)+" 확인서 "+page+"페이지"} hidden={painted!==page}/>
    </>}
  </div>;
}

export function InspectionComparison({ data, onClose }: { data:ComparisonData; onClose:()=>void }) {
  const {files,selected,read,serial,company,demo,limited}=data;
  const [[a,b],setPair] = useState(()=>choosePair(files,selected));
  const [zoom,setZoom]=useState(100);
  const [split,setSplit]=useState(50);
  const [overlay,setOverlay]=useState(()=>typeof window!=="undefined" && window.innerWidth<780);
  const [expired,setExpired]=useState(false);
  const viewport=useRef<HTMLDivElement>(null);
  const left=useRef<HTMLDivElement>(null),right=useRef<HTMLDivElement>(null);
  const pair=a>=0;
  const layered=pair && overlay;
  useEffect(()=>{
    if (!files.length) return;
    const validUntil=Math.min(...files.map(d=>Date.parse(d.expiresAt)));
    const check=()=>{if(Date.now()>=validUntil)setExpired(true)};
    check();
    const timer=window.setInterval(check,15000);
    return ()=>window.clearInterval(timer);
  },[files]);
  function select(side:number,idx:number) {
    const other=side===0 ? b : a;
    if (other<0 || idx===other) return;
    setPair([Math.max(idx,other),Math.min(idx,other)]);
    viewport.current?.scrollTo(0,0);
  }
  function sync(event:UIEvent<HTMLDivElement>,other:HTMLDivElement|null) {
    if(layered || !other) return;
    const source=event.currentTarget;
    if(Math.abs(other.scrollLeft-source.scrollLeft)>1) other.scrollLeft=source.scrollLeft;
  }
  return <Dialog open onOpenChange={v=>{if(!v)onClose()}}>
    <DialogContent className="proof-viewer">
      <header>
        <div><DialogTitle>확인서 이미지 비교</DialogTitle>
          <DialogDescription>{company} · {serial} · {demo?"가상 문서":"내 문서함"} {files.length}건{limited?" · 최근 검색 범위":""}</DialogDescription></div>
        <span>{demo?"예시 PDF":"생성일 기준 · KST"}</span>
      </header>
      {expired || !files.length ? <div className="proof-status"><p>{expired?"보관 기한이 지난 문서가 있습니다. 닫고 다시 조회하세요.":"같은 고객사·시리얼로 보관 중인 PDF가 없습니다."}</p>
        <p>문서함에서 사용 기한과 PDF 생성 상태를 확인하세요.</p></div> : <>
        <div className="proof-pickers">{[a,b].map((index,i)=>index<0 ? <p key={i}>비교할 다른 PDF가 없어 한 건만 표시합니다.</p> :
          <label key={i}><strong>{i===0?"이전":pair?"이후":"확인서"}</strong>
            <select value={index} aria-label={i===0?"이전 확인서":"이후 확인서"} disabled={!pair} onChange={e=>select(i,Number(e.target.value))}>
              {files.map((doc,j)=><option key={doc.id} value={j} disabled={j===(i===0?b:a)}>{formatKst(doc.createdAt).replace(" KST","")} · {files.length-j}번</option>)}
            </select>
          </label>)}</div>
        <div className="proof-controls">
          {pair && <div role="group" aria-label="비교 방식">
            <button type="button" aria-pressed={!overlay} onClick={()=>setOverlay(false)}><Columns2 size={15}/>나란히</button>
            <button type="button" aria-pressed={overlay} onClick={()=>setOverlay(true)}><ArrowLeftRight size={15}/>겹쳐 보기</button>
          </div>}
          <div role="group" aria-label="두 문서 동시 확대">
            <button type="button" disabled={zoom<=75} aria-label="축소" onClick={()=>setZoom(v=>v-25)}><Minus size={16}/></button>
            <button type="button" aria-label="크기 초기화" onClick={()=>setZoom(100)}><RotateCcw size={14}/>{zoom}%</button>
            <button type="button" disabled={zoom>=225} aria-label="확대" onClick={()=>setZoom(v=>v+25)}><Plus size={16}/></button>
          </div>
          {layered && <label className="proof-slider">
            <span>이후</span><input type="range" min="0" max="100" value={split} aria-label="이전 확인서 표시 비율" aria-valuetext={"이전 문서 "+split+"%"} onChange={e=>setSplit(Number(e.target.value))}/><span>이전</span>
          </label>}
        </div>
        <div ref={viewport} className="proof-stage" data-layered={layered} data-single={!pair}>
          <div className="proof-track" style={layered?{width:zoom+"%"}:undefined}>
            {[a,b].map((idx,i)=>idx<0 ? null :
              <div key={i} ref={i===0?left:right} className="proof-pane" onScroll={e=>sync(e,i===0?right.current:left.current)}
                style={layered && i===0 ? {clipPath:"inset(0 "+(100-split)+"% 0 0)"}:undefined}>
                <div style={{width:layered?"100%":zoom+"%",marginInline:"auto"}}>
                  <PdfImage key={files[idx].id} doc={files[idx]} read={read} side={i===0?"이전":"이후"}/>
                </div>
              </div>)}
            {layered && <div className="proof-divider" aria-hidden style={{left:split+"%"}} />}
          </div>
        </div>
        <footer>{!pair?"확인서 원본을 읽기 전용으로 표시합니다.":layered?"왼쪽은 이전 문서, 오른쪽은 이후 문서입니다. 슬라이더로 경계를 움직이세요.":"두 문서를 함께 확대하고 같은 위치로 스크롤할 수 있습니다."} 문서 생성일과 실제 수집일은 다를 수 있습니다.</footer>
      </>}
    </DialogContent>
  </Dialog>;
}
