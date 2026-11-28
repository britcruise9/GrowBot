/* 1114 BODY VOICE planner (tester switch ?bodyvoice=1; next.html loads this file only when the switch is on).
   Brit 11-14: "basically every sound should be matched to certain movements... fast but also not repetitive... short
   sequences to match its feeling in the moment, including its stance." Design: internal notes
   (pick P plus four grafts, with the safety guards). Pure: no transport, no storage, no clock, no sensors.
   In: the reply's sound word, the notes blip drew for it, his emotion word, his stored mood, his style (5 numbers from
   his soul) and the scale the page allows. Out: leg frames {l,r,ms} that start and end at rest tall 50/130.
   THE AXES (expression.js): height h = (r-l)/2 (rest tall = 40), twist w = (l+r)/2 - 90. On the wire l = 90-h+w,
   r = 90+h+w. Limits (SAFETY G13): h 30..48, twist within 5, each leg within 12 of 50/130, a twist reversal takes at
   least 400 ms, 1.2 to 1.6 s in all, at most 8 frames, the first frame 50/130 for 20 ms (the anchor: from cold the
   chip writes both servos where the legs already stand, zero travel), the last frame exactly 50/130.
   ONE LEG LEADS (graft 2): every move of both legs is split in two frames, the lead leg first. From the first frame
   (the cold start) only the lead leg travels, over half the move; later moves give the lead leg a 40-100 ms head start.
   With 8 frames a third beat is a one-leg beat (its own lead, one frame). Every frame, the in-between ones too, stays in
   the band. NOT REPETITIVE: a phrase that looks like the one before or this word's last one (within 2 degrees and
   80 ms, mirror image too) is played smaller, lower, taller, bigger or one beat shorter.
   A FIXED CHARACTER PER SOUND WORD (graft 1): a purr sways, a droop sinks, a trill wiggles, a chirp perks (rising
   first note) or taps (falling first note). The notes then shape it: how many beats, how high each beat goes, which
   side he rocks to first. HIS FEELING SETS THE STANCE (graft 3): alert +6, happy +5, curious +2 with a small tilt,
   calm 0, scared -6, plus his stored mood; arousal sets size and pace. ES5 only. */
(function(root){
  "use strict";
  var REST={l:50,r:130}, H_REST=40, H_MIN=30, H_MAX=48, W_MAX=5, LEG_MAX=12, PEAK_MIN=5, MS_MIN=1200, MS_MAX=1600, FRAMES_MAX=8, REVERSE_MS=400, MOVE_MS=200, ANCHOR_MS=20;
  var BASE={chirp:880,trill:990,whistle:1200,warble:700,blip:760,alarm:300,squeal:1400,droop:320,fanfare:520,purr:200,hum:240,beep:680,sing:760,word:520};   // = blip's own table (next.html)
  var CHAR={chirp:"perk|tap",squeal:"perk",whistle:"perk",blip:"tap",beep:"tap",purr:"sway",hum:"breath",droop:"sink",trill:"wiggle",warble:"rock",fanfare:"bob",sing:"bob",word:"bob",alarm:"flinch"};
  var EMO={calm:{h:0,v:0.2,e:0.3},curious:{h:2,tilt:2,v:0.3,e:0.55},happy:{h:5,v:0.8,e:0.7},alert:{h:6,v:-0.1,e:0.8},scared:{h:-6,v:-0.6,e:0.85}};   // h = the judge's stance offsets (B); v,e = the page's EMO2MOOD
  var STYLE={amp:[0.8,1.2,1],tempo:[0.85,1.15,1],lift:[-3,3,0],lean:[-3,3,0],snap:[0.2,0.8,0.5]};   // [min,max,default]; soul.js normalizeSoul clamps the same ranges
  function own(o,k){ return Object.prototype.hasOwnProperty.call(o,k); }
  function clamp(x,a,b){ return x<a?a:x>b?b:x; }
  function num(x,d){ x=+x; return isFinite(x)?x:d; }
  function character(kind,notes){ kind=String(kind||""); if(!own(CHAR,kind)) return "";
    var c=CHAR[kind]; if(c.indexOf("|")<0) return c;
    var n=notes&&notes[0]; return (n&&+n.f1<+n.f)?"tap":"perk"; }                     // chirp: a rising first note perks, a falling one taps
  function base(kind){ return own(BASE,String(kind||""))?BASE[kind]:760; }
  function sideOf(notes){ var n=notes&&notes[0]; return (n&&+n.f1<+n.f)?-1:1; }
  function sig(kind,b,notes){ var s=String(kind||"")+":"+(notes?notes.length:0)+":";
    for(var i=0;notes&&i<notes.length;i++) s+=(+notes[i].f>=b?"u":"d");
    return s+":"+(sideOf(notes)<0?"f":"r"); }                                           // the shape a person can hear: note count, up/down pattern, first sweep
  /* each robot's own way of moving: 5 numbers seeded once from its tag (a string hash, then a 32-bit LCG; every
     product stays under 2^53, so it is exact in plain ES5 doubles) */
  function seedStyle(seed){ var h=7, s=String(seed||"growbot"), i;
    for(i=0;i<s.length;i++) h=(h*31+s.charCodeAt(i))%4294967296;
    for(i=0;i<4;i++) h=(h*1664525+1013904223)%4294967296;
    function rnd(){ h=(h*1664525+1013904223)%4294967296; return h/4294967296; }
    var o={}; Object.keys(STYLE).forEach(function(k){ var r=STYLE[k]; o[k]=Math.round((r[0]+(r[1]-r[0])*rnd())*1000)/1000; }); return o; }
  function cleanStyle(x){ if(!x||typeof x!=="object"||Array.isArray(x)) return null; var o={};
    Object.keys(STYLE).forEach(function(k){ var r=STYLE[k], v=+x[k]; o[k]=isFinite(v)?clamp(v,r[0],r[1]):r[2]; }); return o; }
  /* a brain gesture as numbers only, for later dream growth (nothing reads these in v1): frame count, peak (deg from
     rest tall), mean height and twist, side share (twist travel over all travel), median frame ms, hold seconds */
  function noteOf(steps,hold){ if(!Array.isArray(steps)||!steps.length) return null;
    var pk=0, hs=0, ws=0, dh=0, dw=0, ms=[], i, s, h, w, ph=null, pw=null;
    for(i=0;i<steps.length&&i<8;i++){ s=steps[i]; var l=num(s.l,90), r=num(s.r,90); h=(r-l)/2; w=(l+r)/2-90;
      pk=Math.max(pk,Math.abs(l-REST.l),Math.abs(r-REST.r)); hs+=h; ws+=w; ms.push(num(s.ms,500));
      if(ph!==null){ dh+=Math.abs(h-ph); dw+=Math.abs(w-pw); } ph=h; pw=w; }
    var n=ms.length; ms.sort(function(a,b){ return a-b; });
    return {n:n,pk:Math.round(pk),h:Math.round(hs/n),w:Math.round(ws/n),sd:(dh+dw)>0?Math.round(dw/(dh+dw)*100)/100:0,ms:Math.round(ms[n>>1]),hold:Math.round(clamp(num(hold,0),0,60))}; }

  function legs(h,w){ return {l:90-h+w,r:90+h+w}; }
  function inBand(l,r,slack){ var h=(r-l)/2, w=(l+r)/2-90; slack=slack||0;
    return h>=H_MIN-slack&&h<=H_MAX+slack&&Math.abs(w)<=W_MAX+slack&&Math.abs(l-REST.l)<=LEG_MAX&&Math.abs(r-REST.r)<=LEG_MAX; }
  /* how far one leg alone may move from pose S (leg key, direction sd: the leg goes to S[key]-sd*m) and stay in the band */
  function tapRoom(S,key,sd,want){ var m=Math.floor(want), t;
    for(;m>0;m--){ t={l:S.l,r:S.r}; t[key]=S[key]-sd*m; if(inBand(t.l,t.r)) break; }
    return sd*m; }
  function g(r){ return 0.75+0.25*r; }                                                    // a note's height (-1..1) as a size, 0.5..1
  function gw(r){ return 0.85+0.15*r; }                                                   // the same for a side lean, 0.7..1 (a sway stays a sway)
  function poses(ch,A,s,rel,n){ var r0=rel[0], r1=rel[1], r2=rel[2];
    switch(ch){
      case "perk": return [[-0.35*A,0,0.7,"antic"],[A*(0.75+0.25*r0),2*s,1],[0.45*A*(1+0.25*r1),-s,1]];
      case "sway": return n>=3?[[-0.2*A*g(r0),5*s*gw(r1),1.2],[-0.3*A*g(r2),-5*s*gw(r0),1.4],[-0.1*A,2*s*gw(r2),1]]:[[-0.2*A*g(r0),5*s*gw(r1),1.2],[-0.3*A*g(r1),-5*s*gw(r0),1.4]];
      case "sink": return n>=3?[[-0.8*A*g(r0),0,1.3],[-1*A,1.5*s*gw(r1),1],[-0.6*A*g(r2),0,0.8]]:[[-0.8*A*g(r0),0,1.3],[-1*A,1.5*s*gw(r1),1]];
      case "wiggle": return [[0.3*A*r0,5*s,0.8],[-0.25*A,-5*s,0.9],[0.3*A*r2,4*s,0.8]];   // three quick beats side to side
      case "rock": return [[0.5*A*g(r0),4*s*gw(r1),1.3],[-0.5*A*g(r1),-4*s*gw(r2),1.4]];  // two slow leans (a trill wiggles, a warble rocks)
      case "bob": return n>=3?[[A*(0.7+0.3*r0),0,1],[-0.35*A,0,0.9],[0.75*A*(0.7+0.3*r1),0,1]]:[[A*(0.7+0.3*r0),0,1],[-0.35*A,0,0.9]];
      case "breath": return [[0.7*A*g(r0),0,1.5],[-0.2*A*g(r1),0,1.3]];
      case "flinch": return [[-1*A,-4*s*gw(r0),0.6],[-0.8*A*g(r1),-3*s,1.2],[-0.3*A*g(r2),0,1]];
    } return [[0.5*A,0,1]]; }
  /* plan(p): p.kind, p.notes [{f,f1}], p.base, p.emo, p.mood {v,e}, p.style, p.scale (0..1), p.prev (last frames),
     p.prevSame (this word's last frames), p.lead ("l"|"r", optional). Returns {frames,ch,peak,ms,lead,h0,a} or null for a word with no character. */
  function plan(p){ p=p||{}; var kind=String(p.kind||""), notes=Array.isArray(p.notes)&&p.notes.length?p.notes.slice(0,4):[{f:base(kind),f1:base(kind)}];
    var ch=character(kind,notes); if(!ch) return null;
    var st=cleanStyle(p.style)||cleanStyle({}), b=num(p.base,base(kind)), s=sideOf(notes), E=own(EMO,String(p.emo||""))?EMO[p.emo]:null;
    var mood=p.mood&&typeof p.mood==="object"?p.mood:{}, mv=clamp(num(mood.v,0.2),-1,1), me=clamp(num(mood.e,0.4),0,1);
    var e=E?0.6*E.e+0.4*me:me, rel=[], i, relSum=0;
    for(i=0;i<3;i++){ var nt=notes[Math.min(i,notes.length-1)]; rel.push(clamp(Math.log(Math.max(1,num(nt.f,b))/b)/Math.LN2/0.8,-1,1)); }
    for(i=0;i<notes.length;i++) relSum+=clamp(Math.log(Math.max(1,num(notes[i].f,b))/b)/Math.LN2/0.8,-1,1);
    var h0=clamp(H_REST+(E?E.h:0)+st.lift+3*mv+1.5*relSum/notes.length,H_MIN+2,H_MAX-1);
    var lead=p.lead==="l"||p.lead==="r"?p.lead:((s*(st.lean>=0?1:-1))>0?"l":"r");
    var w0=clamp(0.5*st.lean+(E&&E.tilt?E.tilt*(lead==="l"?1:-1):0),-2.5,2.5);
    var A=clamp((4+6*e)*st.amp*clamp(num(p.scale,1),0.2,1)+(kind==="squeal"?2:kind==="fanfare"?1:0),3,10);
    var D=clamp((1640-400*e)*st.tempo,MS_MIN,MS_MAX), lag=Math.round(clamp(60*st.tempo,40,100));
    var snapOn=st.snap*e>0.25, out=null, V=[[1,0,3],[0.65,0,3],[1,-3,3],[1,3,3],[1.4,0,3],[0.65,-3,3],[1,0,2],[1.4,-5,2]], t, A1, h1, kp=3;
    /* not repetitive (Brit): a phrase that looks like the one before, or like this word's last one (every frame within
       2 degrees and 80 ms, its mirror image too), is played another visible way: smaller, lower, taller, bigger or one beat fewer */
    for(t=0;t<V.length;t++){ A1=clamp(A*V[t][0],3,10); h1=clamp(h0+V[t][1],H_MIN+2,H_MAX-1); kp=V[t][2];
      out=fit(ch,A1,s,rel,notes.length,h1,w0,D,lead,lag,snapOn,kp);
      if(!near(out.frames,p.prev)&&!near(out.frames,p.prevSame)) break; }
    for(var tries=0;tries<3&&sameFrames(out.frames,p.prev);tries++){                      // never back to back identical: swap the lead leg, then nudge the stance
      if(tries===0) lead=lead==="l"?"r":"l"; else h1=clamp(h1+(h1<H_MAX-2?1:-1),H_MIN+2,H_MAX-1);
      out=fit(ch,A1,s,rel,notes.length,h1,w0,D,lead,lag,snapOn,kp); }
    out.ch=ch; out.lead=lead; out.h0=Math.round(h0); out.a=Math.round(A1*10)/10; out.e=Math.round(e*100)/100;
    return out; }
  /* at most 8 frames: three key poses where they fit, the third as a one-leg beat when that is what fits, else two */
  function fit(ch,A,s,rel,n,h0,w0,D,lead,lag,snapOn,most){ var out=build(ch,A,s,rel,n,h0,w0,D,lead,lag,snapOn,most,false);
    if(most>2&&out.frames.length>FRAMES_MAX) out=build(ch,A,s,rel,n,h0,w0,D,lead,lag,snapOn,most,true);
    if(out.frames.length>FRAMES_MAX||out.peak<PEAK_MIN) out=build(ch,A,s,rel,n,h0,w0,D,lead,lag,snapOn,2,false);
    return out; }
  function mirror(F){ return F.map(function(f){ var w=(f.l+f.r)/2-90; return {l:f.l-2*w,r:f.r-2*w,ms:f.ms}; }); }
  function close(a,b){ if(!Array.isArray(a)||!Array.isArray(b)||a.length!==b.length) return false;
    for(var i=0;i<a.length;i++) if(Math.abs(a[i].l-b[i].l)>2||Math.abs(a[i].r-b[i].r)>2||Math.abs(a[i].ms-b[i].ms)>80) return false; return true; }
  function near(a,b){ return Array.isArray(b)&&(close(a,b)||close(a,mirror(b))); }
  function sameFrames(a,b){ if(!Array.isArray(a)||!Array.isArray(b)||a.length!==b.length) return false;
    for(var i=0;i<a.length;i++) if(a[i].l!==b[i].l||a[i].r!==b[i].r||a[i].ms!==b[i].ms) return false; return true; }
  /* the nearest whole-degree pose inside the band (rounding can leave a pose half a degree out) */
  function over(l,r){ var h=(r-l)/2, w=(l+r)/2-90; return Math.max(0,H_MIN-h)+Math.max(0,h-H_MAX)+Math.max(0,Math.abs(w)-W_MAX)+Math.max(0,Math.abs(l-REST.l)-LEG_MAX)+Math.max(0,Math.abs(r-REST.r)-LEG_MAX); }
  function toBand(P){ for(var k=0;k<8&&over(P.l,P.r)>0;k++){ var best=null, bo=over(P.l,P.r), c, j, M=[[1,0],[-1,0],[0,1],[0,-1]];
      for(j=0;j<4;j++){ c=over(P.l+M[j][0],P.r+M[j][1]); if(c<bo){ bo=c; best=M[j]; } }
      if(!best) break; P.l+=best[0]; P.r+=best[1]; } }
  /* the in-between pose of a staggered move: the lead leg alone, as far as the band allows (0: no room that way) */
  function leadStep(q,ld,step){ var a; while(step){ a={l:q.l,r:q.r}; a[ld]=q[ld]+step; if(inBand(a.l,a.r)) return step; step+=step>0?-1:1; } return 0; }
  function build(ch,A,s,rel,n,h0,w0,D,lead,lag,snapOn,keep,proj){ var P=[], i, k, raw=poses(ch,A,s,rel,n);
    if(ch==="sink"||ch==="flinch") h0=Math.min(h0,H_REST);                                 // a droop or an alarm always goes below rest tall, whatever the stance
    if(ch==="tap"){                                                                       // one leg taps: stance, the lead leg out (and half back on 3+ notes), stance, rest
      var S=legs(h0,w0), key=lead==="l"?"l":"r", want=Math.max(4,A*(0.8+0.2*Math.abs(rel[1]))), d=tapRoom(S,key,s,want), T1={l:S.l,r:S.r}, T2={l:S.l,r:S.r};
      if(Math.abs(d)<4&&Math.abs(tapRoom(S,key,-s,want))>Math.abs(d)) d=tapRoom(S,key,-s,want);   // no room that way: tap the other way
      T1[key]=S[key]-d; T2[key]=S[key]+(n>=3?tapRoom(S,key,d>0?-1:1,0.5*Math.abs(d))*-1:0);
      P=[{l:S.l,r:S.r,wt:1},{l:T1.l,r:T1.r,wt:0.8},{l:T2.l,r:T2.r,wt:0.8}]; }
    else { var top=-Infinity, sh=0;
      for(i=0;i<raw.length;i++) if(raw[i][3]!=="antic") top=Math.max(top,h0+raw[i][0]);
      if(ch!=="sink"&&ch!=="flinch"&&top>H_MAX) sh=top-H_MAX;                              // a tall stance keeps its bounce: the beats move down under the 48 ceiling instead of flattening on it
      for(i=0;i<raw.length;i++){ if(raw[i][3]==="antic"&&!snapOn) continue;
        var hh=clamp(raw[i][3]==="antic"?Math.min(h0,H_REST)+raw[i][0]:h0+raw[i][0]-sh,H_MIN,H_MAX), ww=clamp(w0+raw[i][1],-W_MAX,W_MAX), L=legs(hh,ww);   // the anticipation dips below rest tall, where every phrase starts
        P.push({l:L.l,r:L.r,wt:raw[i][2],antic:raw[i][3]==="antic"}); } }
    if(P.length>keep&&P[0].antic) P.shift();                                               // short of room: the anticipation goes first, the settle stays
    P=P.slice(0,keep);                                                                     // the first poses carry the character (the first reversal of a sway or wiggle)
    /* the leg caps: each pose within 12 of rest tall (shape kept), then the whole phrase at least 5 at its peak */
    var pk=0; for(i=0;i<P.length;i++){ var dv=Math.max(Math.abs(P[i].l-REST.l),Math.abs(P[i].r-REST.r));
      if(dv>LEG_MAX){ var gg=LEG_MAX/dv; P[i].l=REST.l+(P[i].l-REST.l)*gg; P[i].r=REST.r+(P[i].r-REST.r)*gg; dv=LEG_MAX; } pk=Math.max(pk,dv); }
    if(pk>0&&pk<PEAK_MIN){ var up=PEAK_MIN/pk; for(i=0;i<P.length;i++){ P[i].l=REST.l+(P[i].l-REST.l)*up; P[i].r=REST.r+(P[i].r-REST.r)*up; } }
    for(i=0;i<P.length;i++){ P[i].l=Math.round(P[i].l); P[i].r=Math.round(P[i].r); toBand(P[i]); }
    /* proj: the last of three beats moves one leg only (one frame, its own lead): the leg that travels more, as far as the band allows */
    if(proj&&P.length===3){ var a0=P[1], b0=P[2], kk=Math.abs(b0.l-a0.l)>=Math.abs(b0.r-a0.r)?"l":"r", dd=b0[kk]-a0[kk];
      while(Math.abs(dd)>=2){ var c0={l:a0.l,r:a0.r}; c0[kk]+=dd; if(inBand(c0.l,c0.r)) break; dd+=dd>0?-1:1; }
      if(Math.abs(dd)>=2){ P[2]={l:a0.l,r:a0.r,wt:b0.wt}; P[2][kk]+=dd; } else P.pop(); }
    P.push({l:REST.l,r:REST.r,wt:ch==="sink"?1.5:ch==="breath"?1.4:1});
    /* time: D shared by weight; a twist reversal at least 400 ms, any move at least 200 ms */
    var W=0, T=[], min=[], prev=REST, tot=0; D-=ANCHOR_MS; for(i=0;i<P.length;i++) W+=P[i].wt;
    for(i=0;i<P.length;i++){ var w1=(prev.l+prev.r)/2-90, w2=(P[i].l+P[i].r)/2-90;
      min.push((w1*w2<0&&Math.abs(w2-w1)>=4)?REVERSE_MS:MOVE_MS); T.push(Math.max(min[i],D*P[i].wt/W)); prev=P[i]; }
    var hi=MS_MAX-ANCHOR_MS, lo=MS_MIN-ANCHOR_MS;
    for(k=0;k<6;k++){ tot=0; for(i=0;i<T.length;i++) tot+=T[i]; if(tot<=hi+0.5) break;
      var free=0; for(i=0;i<T.length;i++) if(T[i]>min[i]) free+=T[i]-min[i];
      for(i=0;i<T.length;i++) if(T[i]>min[i]) T[i]-=(tot-hi)*(T[i]-min[i])/free; }
    tot=0; for(i=0;i<T.length;i++){ T[i]=Math.round(T[i]); tot+=T[i]; } if(tot<lo) T[T.length-1]+=lo-tot; if(tot>hi) T[T.length-1]-=tot-hi;
    /* frames: the lead leg first. Move 0 (from cold): only the lead leg travels, over half the move. Later moves: the
       lead leg starts lag ms ahead (at least 1 degree of it), then both finish together. Alternate leads per move; when
       the lead leg has no room inside the band on its own, the other leg leads that move. */
    var F=[{l:REST.l,r:REST.r,ms:ANCHOR_MS}], q={l:REST.l,r:REST.r}, carry=0;
    for(i=0;i<P.length;i++){ var tgt={l:P[i].l,r:P[i].r}, ms=T[i]+carry, ld=(i%2===0)?lead:(lead==="l"?"r":"l"), ot=ld==="l"?"r":"l";
      var dl=tgt[ld]-q[ld], dot=tgt[ot]-q[ot]; carry=0;
      if(!dl&&!dot){ if(F.length>1) F[F.length-1].ms+=ms; else carry=ms; continue; }           // no change: its time joins the next move
      if(!dl||!dot){ F.push({l:tgt.l,r:tgt.r,ms:ms}); q=tgt; continue; }                       // one leg only: it already leads
      var a={l:q.l,r:q.r}, ma=i===0?Math.round(ms/2):Math.min(lag,ms-MOVE_MS/2), want2=function(x){ if(i===0) return x; var y=Math.round(x*ma/ms); if(!y) y=x>0?1:-1; return Math.abs(y)>Math.abs(x)?x:y; };
      var step=leadStep(q,ld,want2(dl));
      if(!step){ var st2=leadStep(q,ot,want2(dot)); if(st2){ step=st2; ld=ot; } else step=dl>0?1:-1; }   // the in-between pose (one leg moved) stays in the band too
      a[ld]=q[ld]+step;
      F.push({l:a.l,r:a.r,ms:ma}); F.push({l:tgt.l,r:tgt.r,ms:ms-ma}); q=tgt; }
    var peak=0, sum=0; for(i=0;i<F.length;i++){ peak=Math.max(peak,Math.abs(F[i].l-REST.l),Math.abs(F[i].r-REST.r)); sum+=F[i].ms; }
    return {frames:F,peak:peak,ms:sum}; }
  var api={plan:plan,character:character,base:base,sig:sig,seedStyle:seedStyle,cleanStyle:cleanStyle,noteOf:noteOf,
    CHAR:CHAR,EMO:EMO,STYLE:STYLE,REST:REST,LIMITS:{hMin:H_MIN,hMax:H_MAX,wMax:W_MAX,legMax:LEG_MAX,peakMin:PEAK_MIN,msMin:MS_MIN,msMax:MS_MAX,frames:FRAMES_MAX,reverseMs:REVERSE_MS}};
  root.GBBodyVoice=api;
  if(typeof module!=="undefined"&&module.exports) module.exports=api;
})(typeof window!=="undefined"?window:this);
