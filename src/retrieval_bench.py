"""Retrieval benchmark on real NJ zoning ordinances (eCode360 text).
Chunkers: fixed-500 (no overlap), fixed-1200/150, structure-aware-1200/150.
Retrievers: BM25 (rank_bm25) and dense (WordLlama l2_supercat, 256-d, exact cosine).
Query sets built automatically from the ordinance structure (see paper Sec. VI-D)."""
import gzip, json, re, random, time, sys, statistics as st
import numpy as np
from rank_bm25 import BM25Okapi
from wordllama import WordLlama

HEAD=re.compile(r'^## (§\s*[\w.\-]+)\s+(.+)$', re.M)
SKIP=re.compile(r'^(title|short title|purpose|definitions?|word usage|severability|repealer|reserved|effective date|violations and penalties|penalties|statutory authority|interpretation|conflicts?|editor)', re.I)
TOK=re.compile(r'[a-z0-9][a-z0-9\-,\.]*', re.I)
def toks(s): return [t.lower().strip('.,') for t in TOK.findall(s)]

def load(path):
    docs=[]
    for line in gzip.open(path,'rt'):
        o=json.loads(line); t=o['text']
        if len(t)<2000: continue
        secs=[]
        ms=list(HEAD.finditer(t))
        for i,m in enumerate(ms):
            a=m.start(); b=ms[i+1].start() if i+1<len(ms) else len(t)
            secs.append(dict(num=m.group(1), title=m.group(2).strip(), head=m.group(0)[3:].strip(), a=a, b=b))
        docs.append(dict(town=o['town'], chapter=o['chapter'], text=t, secs=secs))
    return docs

def fixed_chunks(doc, size, overlap):
    t=doc['text']; out=[]; step=size-overlap; i=0
    while i<len(t):
        out.append((i, min(len(t),i+size), t[i:i+size])); i+=step
    return out

def struct_chunks(doc, size=1200, overlap=150):
    """Split inside section boundaries; never split a table block; prefix each chunk with town + section heading."""
    t=doc['text']; out=[]
    for s in doc['secs']:
        body=t[s['a']:s['b']]
        # units: paragraphs, but consecutive table rows (' | ') are one unit
        units=[]; cur=[]; off=s['a']
        for para in re.split(r'(\n\s*\n)', body):
            if not para.strip(): off+=len(para); continue
            lines=para.split('\n')
            is_table=sum(' | ' in l for l in lines)>=max(1,len(lines)//2)
            units.append((off, off+len(para), para, is_table)); off+=len(para)
        prefix=f"[{doc['town']}] {s['head']}\n"
        buf=[]; blen=0
        def flush():
            if buf:
                a=buf[0][0]; b=buf[-1][1]; txt=prefix+'\n'.join(u[2] for u in buf)
                out.append((a,b,txt))
        for u in units:
            L=len(u[2])
            if blen+L>size and buf:
                flush()
                # overlap: carry tail of last non-table unit
                last=buf[-1]; tail=[] if last[3] else [(max(last[0],last[1]-overlap), last[1], last[2][-overlap:], False)]
                buf=tail; blen=sum(len(x[2]) for x in buf)
            if L>size and not u[3]:   # very long paragraph: hard-split at sentence ends
                parts=re.split(r'(?<=[.;:])\s+', u[2]); p0=u[0]
                for p in parts:
                    if blen+len(p)>size and buf: flush(); buf=[]; blen=0
                    buf.append((p0,p0+len(p),p,False)); blen+=len(p); p0+=len(p)+1
            else:
                buf.append(u); blen+=L
        flush()
    return out

def build_queries(docs, rng, n_title=300, n_fact=300):
    title_q=[]; fact_q=[]
    for di,d in enumerate(docs):
        for si,s in enumerate(d['secs']):
            if SKIP.match(s['title']) or len(s['title'])<6: continue
            body=d['text'][s['a']:s['b']]
            title_q.append(dict(doc=di, sec=si, q=s['title'], kind='title'))
            # fact lines: table rows or sentences with a number, located >=500 chars after the heading
            for m in re.finditer(r'[^\n]{30,220}', body):
                line=m.group(0)
                if m.start()<500: continue
                if re.search(r'\d', line) and re.search(r'(feet|foot|square|acre|percent|%|stories|height|lot|yard|setback|frontage|coverage|density|units?)', line, re.I):
                    masked=re.sub(r'\d[\d,\.]*','',line)
                    fact_q.append(dict(doc=di, sec=si, q=s['title']+' '+masked, fact=line.strip(), kind='fact')); break
    rng.shuffle(title_q); rng.shuffle(fact_q)
    return title_q[:n_title], fact_q[:n_fact]

def evaluate(docs, chunker_name, chunker, queries, wl, ks=(1,5,10)):
    chunks=[]  # (doc, a, b, text)
    for di,d in enumerate(docs):
        for a,b,txt in chunker(d): chunks.append((di,a,b,txt))
    texts=[c[3] for c in chunks]; docid=np.array([c[0] for c in chunks])
    t0=time.time(); bm=BM25Okapi([toks(x) for x in texts]); t_bm_index=time.time()-t0
    t0=time.time(); E=wl.embed(texts, norm=True, batch_size=256); t_embed=time.time()-t0
    res={}
    for retr in ('bm25','dense'):
        for filt in (True, False):
            hits={k:0 for k in ks}; ans={k:0 for k in ks}; rr=[]; lat=[]
            for q in queries:
                d=docs[q['doc']]; s=d['secs'][q['sec']]
                t0=time.time()
                if retr=='bm25': sc=bm.get_scores(toks(q['q']))
                else: qe=wl.embed([q['q']], norm=True)[0]; sc=E@qe
                if filt: sc=np.where(docid==q['doc'], sc, -1e9)
                top=np.argpartition(-sc, 10)[:10]; top=top[np.argsort(-sc[top])]
                lat.append((time.time()-t0)*1000)
                rel=[ (chunks[i][0]==q['doc'] and min(chunks[i][2],s['b'])-max(chunks[i][1],s['a'])>=100) for i in top]
                ok=[ rel[j] and ('fact' not in q or (q['fact'][:60] in texts[i] and (s['head'] in texts[i] or s['title'] in texts[i]))) for j,i in enumerate(top)]
                for k in ks:
                    hits[k]+=any(rel[:k]); ans[k]+=any(ok[:k])
                first=next((j for j,r in enumerate(rel) if r), None); rr.append(0 if first is None else 1/(first+1))
            n=len(queries)
            res[f'{retr}|{"filtered" if filt else "unfiltered"}']=dict(
                recall={k:hits[k]/n for k in ks}, answerable={k:ans[k]/n for k in ks}, mrr=sum(rr)/n,
                lat_p50=st.median(lat), lat_p95=float(np.percentile(lat,95)))
    return dict(chunker=chunker_name, n_chunks=len(chunks), mean_len=float(np.mean([len(x) for x in texts])),
                bm25_index_s=t_bm_index, embed_s=t_embed, results=res)

if __name__=='__main__':
    path=sys.argv[1]; rng=random.Random(7)
    docs=load(path)
    print('DOCS', len(docs), 'towns', len({d['town'] for d in docs}), 'sections', sum(len(d['secs']) for d in docs), 'chars', sum(len(d['text']) for d in docs), flush=True)
    tq,fq=build_queries(docs, rng)
    print('QUERIES title',len(tq),'fact',len(fq), flush=True)
    wl=WordLlama.load()
    out={'corpus':dict(docs=len(docs), towns=sorted({d['town'] for d in docs}), sections=sum(len(d['secs']) for d in docs), chars=sum(len(d['text']) for d in docs)), 'n_title':len(tq), 'n_fact':len(fq), 'runs':[]}
    for name,fn in [('fixed-500',lambda d:fixed_chunks(d,500,0)),('fixed-1200/150',lambda d:fixed_chunks(d,1200,150)),('structure-aware-1200/150',struct_chunks)]:
        for qs,label in ((tq,'title'),(fq,'fact')):
            r=evaluate(docs,name,fn,qs,wl); r['queries']=label; out['runs'].append(r)
            print('RUN', json.dumps(r), flush=True)
    json.dump(out, open(sys.argv[2],'w'), indent=1)
    # save a few example queries for the paper
    json.dump({'title':tq[:5],'fact':[{k:v for k,v in q.items()} for q in fq[:5]]}, open(sys.argv[2].replace('.json','_examples.json'),'w'), indent=1)
