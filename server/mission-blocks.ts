// Partition already-redacted text into bounded, contiguous excerpts. A header
// is a navigation hint only. It cannot count as a citation or as a test run.
import { hashText } from "./resume-plan";

export type Fragment = {
  key: string; offset: number; first: number; last: number; name: string; body: string; rank: number;
};
const folded = (s:string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase();
const declaration = /^(?:(?:export |default |async )*(?:def|class|function|func|fn)\s+)([A-Za-z_][A-Za-z_0-9]*)/;

export function selectBlocks(path:string, lines:string[], emitted:Set<number>, anchors:string[],
    titles:string[], seen:Set<string>, budget:number, count:number, request:string, indexOnly=false) {
  const title=folded(titles.join(" "));
  const words = new Set([...anchors.map(folded), ...(title.match(/[a-z0-9]{5,}/g) ?? []).map(w=>w.slice(0,6))]);
  // Match English identifiers as well as common Portuguese task terminology.
  const related = [
    ["ferrament","tool","invoke","entrega","duplic","penden","paralel","concurr"],
    ["histor","marcad","marker","isolam","convers","context"],
    ["format","contrat","template","instruc","prompt"],
    ["buffer","limite","memory","memoria","max_chars","exced"],
    ["gerac","generation","reenvio","retry"],
    ["interrup","interrom","interrupted","abort","stream","cancel"],
    ["vazio","empty","invalid","falha","erro","fragment"],
    ["recuper","previous_response_id","continuid","continuity"],
  ];
  for(const group of related) if(group.some(w=>title.includes(w))) group.forEach(w=>words.add(w));
  const terms=[...words].filter(w=>w.length>=3).slice(0,64);
  const wanted = folded(request.slice(0,100000));
  const candidates:Fragment[]=[];
  const max=Math.min(5900,budget-80);
  let declared="",start=0,chars=0,offset=0;
  const offsets = new Uint32Array(lines.length);
  for (let i=0;i<lines.length;i++) { offsets[i]=offset; offset+=lines[i].length+1; }
  function flush(end:number) {
    if (end<=start) return;
    const off=offsets[start];
    const part=lines.slice(start,end);
    const raw=part.join("\n");
    const first=start+1;
    const useful=part.some((s,i)=>!emitted.has(start+i) && s.trim() && !/^\s*(#|\/\/)/.test(s));
    start=end; chars=0;
    if(!useful || !raw.trim() || raw.length>max || candidates.length>=6000) return;
    const name=declared.slice(0,88);
    const id=folded(name), text=folded(raw);
    const code=/\b(?:assert\w*|expect|should)\b/.test(text);
    const test=/^(?:test_|it_)/.test(id);
    let rank=(test?8:0)+(code?6:0);
    if(id.length>5 && wanted.includes(id)) rank+=30;
    if(/diagnos/.test(wanted) && /diagnos|correlat|sem_stdout/.test(id)) rank+=18;
    for(const term of terms) rank+=id.includes(term)?5:text.includes(term)?1:0;
    if(!rank && !name) return;
    const key=hashText(JSON.stringify([path,raw]));
    candidates.push({key,offset:off,first,last:end,name,body:raw,rank});
  }
  for(let i=0;i<lines.length;i++){
    const line=lines[i];
    const symbol=declaration.exec(line)?.[1];
    const decorator=line.startsWith("@");
    if (symbol || decorator || /^#{1,4} /.test(line)) {
      if (!(symbol && lines[start]?.startsWith("@") && !declared)
          && !(decorator && lines[start]?.startsWith("@") && !declared)) flush(i);
      declared=symbol ?? "";
    }
    if (chars+line.length+1>max) flush(i);
    if(line.length+1>max){start=i+1;chars=0;continue;}
    chars+=line.length+1;
  }
  flush(lines.length);
  candidates.sort((a,b)=>b.rank-a.rank || a.first-b.first);
  const selected:Fragment[]=[], optional:Fragment[]=[];
  const unique = new Set<string>();
  let used=0;
  for (const c of candidates) {
    if(unique.has(c.key)) continue;
    unique.add(c.key);
    const cost=c.body.length+48;
    if(!indexOnly && !seen.has(c.key) && used+cost<=budget && selected.length<16) {
      selected.push(c); used+=cost;
    } else if(optional.length<count) optional.push(c);
  }
  return {selected,optional};
}
