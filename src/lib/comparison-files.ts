export type ComparablePdf = {
  id: string; serial: string; companyName: string; createdAt: string; expiresAt: string;
  pdf: { fileName: string; downloadUrl: string } | null;
};

const serialKey = (value:string) => /^(?:LO)?\d{4,}$/i.test(value.trim()) ? value.trim().replace(/^LO/i,"") : "";
const nameKey = (value:string) => value.trim().replace(/\s+/g, " ").toLowerCase();

export function comparisonFiles(rows: ComparablePdf[], serial:string, company:string, now:number) {
  const key=serialKey(serial);
  if (!key || !nameKey(company)) return [];
  const found = new Set<string>();
  return rows.filter(doc=>{
    if(!doc.pdf || !doc.id || found.has(doc.id) || !Number.isFinite(Date.parse(doc.createdAt)) ||
      !(Date.parse(doc.expiresAt)>now) || serialKey(doc.serial)!==key || nameKey(doc.companyName)!==nameKey(company)) return false;
    found.add(doc.id);
    return true;
  }).sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt) || b.id.localeCompare(a.id));
}

export function choosePair(docs: ComparablePdf[], selected?:string): [number,number] {
  if (docs.length<2) return [-1,docs.length-1];
  const recent=Math.max(0,docs.findIndex(doc=>doc.id===selected));
  const day=(i:number)=>new Date(Date.parse(docs[i].createdAt)+9*3600000).toISOString().slice(0,10);
  const prior=docs.findIndex((_,i)=>i>recent && day(i)!==day(recent));
  if(prior>recent) return [prior,recent];
  if(recent+1<docs.length) return [recent+1,recent];
  return [recent,recent-1];
}
