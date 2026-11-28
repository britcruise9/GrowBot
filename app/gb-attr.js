/* GB-ATTR (1114, marketing brief): which post or source made a sale. Plain ES5, no cookie, no PostHog of its own.
   1. On landing it keeps ?src=, utm_*, Google click ids (gclid/gbraid/wbraid) and the referrer HOST (never the full URL).
      localStorage gb_attr_first = the first landing that came from outside (never replaced once set).
      sessionStorage gb_attr_last = this tab's landing (a weaker landing never replaces a stronger one).
      localStorage gb_attr_named = the first landing with a named source (never replaced once set), so a post's src
      still counts when the very first visit was only a referrer or an internal link.
   2. A click on an artoftheproblem.com/cart/VARIANT:QTY link (and gbAdTag(u) for links the app builds in JS) appends
      utm_source/medium/campaign/content + attributes[src], [ref], [src_first], [ph_did]. attributes[pb_did] and every
      other existing parameter stay as they are. Re-tagging the same link gives the same link (no double parameters).
   3. A click on a link that takes the visitor to the other site (store page to growbot.dev; growbot.dev/start or the
      store growbot-preview page from growbot.dev) carries the credited src (when the link has none or an internal one)
      and the Google click ids, because the other site cannot read this site's storage.
   4. Where PostHog is already on the page, it registers src as a super property. It never loads PostHog.
   Which landing gets the credit: this tab's own named source (a post's ?src= or a Google click) first, because that is
   the visit that led to the buy; else the first named source; else a referrer or an internal src. The first named src
   (else the first-touch src) is still sent as attributes[src_first] when it differs.
   The same code is pasted on the Shopify growbot-preview page (internal notes). Keep both equal.
   No '<' is ever followed by a letter here, so no HTML editor can mistake code for a tag. */
(function(w,d){
  if(!w||!d||w.GBAttr)return;
  var FK="gb_attr_first",LK="gb_attr_last",NK="gb_attr_named",
      INTERNAL={start:1,lp:1,check:1,about:1,build:1},
      CLICK=["gclid","gbraid","wbraid"],
      UTM=["utm_source","utm_medium","utm_campaign","utm_content","utm_term"],
      OURS={"utm_source":1,"utm_medium":1,"utm_campaign":1,"utm_content":1,"gclid":1,"gbraid":1,"wbraid":1,
            "attributes[src]":1,"attributes[ref]":1,"attributes[src_first]":1,"attributes[ph_did]":1},
      SITE=/(^|\.)growbot\.dev$|^growbot-marketing-preview\.vercel\.app$/,
      STORE=/^(www\.)?artoftheproblem\.com$/,
      mem={first:null,last:null,named:null},
      has=Object.prototype.hasOwnProperty;
  function clean(v,n){return String(v==null?"":v).replace(/[^A-Za-z0-9_.-]/g,"").slice(0,n||100);}
  function dec(s){try{return decodeURIComponent(String(s).replace(/\+/g," "));}catch(e){return null;}}
  function query(s){
    var o={},p=String(s||"").replace(/^\?/,"").split("&"),i,j,k;
    for(i=0;i< p.length;i++){if(!p[i])continue;j=p[i].indexOf("=");k=dec(j<0?p[i]:p[i].slice(0,j));
      if(k!==null&&!has.call(o,k))o[k]=j<0?"":(dec(p[i].slice(j+1))||"");}
    return o;
  }
  function here(){try{return String(w.location.hostname||"").toLowerCase();}catch(e){return "";}}
  function self(h){var me=here();return h===me||(SITE.test(h)&&SITE.test(me))||(STORE.test(h)&&STORE.test(me));}
  function refHost(){
    var r="",m,h;try{r=String(d.referrer||"");}catch(e){}
    m=/^https?:\/\/([^\/?#]+)/i.exec(r);if(!m)return "";
    h=m[1].replace(/^.*@/,"").replace(/:\d*$/,"").toLowerCase();
    return /^[a-z0-9.-]{1,253}$/.test(h)&&!self(h)?h:"";
  }
  function norm(o){   // rebuild a stored touch from known, cleaned fields only
    var t={},i,v;if(!o||typeof o!=="object")return null;
    v=clean(o.src);if(v)t.src=v;
    for(i=0;i< UTM.length;i++){v=clean(o[UTM[i]]);if(v)t[UTM[i]]=v;}
    for(i=0;i< CLICK.length;i++){v=clean(o[CLICK[i]],200);if(v)t[CLICK[i]]=v;}
    v=String(o.ref==null?"":o.ref).toLowerCase();if(/^[a-z0-9.-]{1,253}$/.test(v))t.ref=v;
    if(typeof o.path==="string")t.path=o.path.slice(0,100);
    if(typeof o.t==="number")t.t=o.t;
    return t;
  }
  function paid(t){return !!(t&&(t.gclid||t.gbraid||t.wbraid));}
  function rank(t){   // 2 = a named source (a post's src, a utm_source, a Google click); 1 = a referrer or internal src only
    if(!t)return 0;
    if((t.src&&!INTERNAL[t.src.toLowerCase()])||paid(t))return 2;
    return t.src||t.ref?1:0;
  }
  function landing(){
    var q,t,s;try{q=query(w.location.search);}catch(e){q={};}
    t=norm(q)||{};delete t.path;delete t.t;delete t.ref;
    s=refHost();if(s)t.ref=s;
    if(!t.src&&t.utm_source)t.src=clean(t.utm_source+(t.utm_campaign?"-"+t.utm_campaign:""));
    try{t.path=String(w.location.pathname||"").slice(0,100);}catch(e){}
    t.t=new Date().getTime();
    return t;
  }
  function rd(st,k){try{var v=w[st].getItem(k);return v?norm(JSON.parse(v)):null;}catch(e){return null;}}
  function wr(st,k,o){try{w[st].setItem(k,JSON.stringify(o));}catch(e){}}
  function first(){return rd("localStorage",FK)||mem.first;}
  function last(){return rd("sessionStorage",LK)||mem.last;}
  function named(){return rd("localStorage",NK)||mem.named;}
  function capture(){
    var t=landing(),r=rank(t),f,l,n;if(!r)return;
    f=rd("localStorage",FK);if(!f)wr("localStorage",FK,t);mem.first=f||t;
    n=rd("localStorage",NK);if(!n&&r===2)wr("localStorage",NK,t);mem.named=n||(r===2?t:null);
    l=rd("sessionStorage",LK);if(!l||r>=rank(l)){wr("sessionStorage",LK,t);mem.last=t;}else mem.last=l;
  }
  function credit(){
    var f=first(),l=last(),n=named(),rf=rank(f),rl=rank(l),
        c=rl===2?l:rank(n)===2?n:rl?l:rf?f:null;
    return {c:c||{},f:n||f||{}};
  }
  function phid(){
    try{var p=w.posthog,v;if(p&&typeof p.get_distinct_id==="function"){v=p.get_distinct_id();
      if(v!=null&&/^[A-Za-z0-9_.:-]{1,100}$/.test(String(v)))return String(v);}}catch(e){}
    return "";
  }
  function props(){   // what a checkout click sends, also handy for analytics events
    var k=credit(),c=k.c,s=c.src||"",lo=s.toLowerCase(),o={},i;
    o.utm_source=s&&!INTERNAL[lo]?(lo.split(/[-_]/)[0]||lo):paid(c)?"google":c.ref?c.ref:s?lo:"direct";
    o.utm_medium=paid(c)?"paid":"organic";
    o.utm_campaign="growbot";
    if(s){o.utm_content=s;o.src=s;}
    if(c.ref)o.ref=c.ref;
    if(k.f.src&&k.f.src!==s)o.src_first=k.f.src;
    for(i=0;i< CLICK.length;i++)if(c[CLICK[i]])o[CLICK[i]]=c[CLICK[i]];
    return o;
  }
  function setParams(u,add,drop){
    var h="",i=u.indexOf("#"),base,qs,keep=[],parts,j,k;
    if(i>=0){h=u.slice(i);u=u.slice(0,i);}
    i=u.indexOf("?");base=i<0?u:u.slice(0,i);qs=i<0?"":u.slice(i+1);parts=qs?qs.split("&"):[];
    for(j=0;j< parts.length;j++){if(!parts[j])continue;k=dec(parts[j].split("=")[0]);if(k===null||!has.call(drop,k))keep.push(parts[j]);}
    for(j=0;j< add.length;j++)keep.push(add[j][0]+"="+encodeURIComponent(add[j][1]));
    return base+(keep.length?"?"+keep.join("&"):"")+h;
  }
  function tag(u){
    try{
      var o=props(),a=[],i,p=phid(),n=["utm_source","utm_medium","utm_campaign","utm_content"].concat(CLICK);
      u=String(u);
      for(i=0;i< n.length;i++)if(o[n[i]])a.push([n[i],o[n[i]]]);
      if(o.src)a.push(["attributes[src]",o.src]);
      if(o.ref)a.push(["attributes[ref]",o.ref]);
      if(o.src_first)a.push(["attributes[src_first]",o.src_first]);
      if(p)a.push(["attributes[ph_did]",p]);
      return setParams(u,a,OURS);
    }catch(e){return u;}
  }
  function isCart(a){
    var hn=String(a.hostname||"").toLowerCase(),p=String(a.pathname||"");
    if(p.charAt(0)!=="/")p="/"+p;
    return STORE.test(hn)&&/^\/cart\/\d+:\d+/.test(p);
  }
  function hop(a){   // a link to the other site: store page to growbot.dev, or growbot.dev to /start (redirects to the store) or the store page
    var hn=String(a.hostname||"").toLowerCase(),p=String(a.pathname||""),me=here();
    if(p.charAt(0)!=="/")p="/"+p;
    if(SITE.test(hn))return STORE.test(me)||(SITE.test(me)&&/^\/start(\/|\.html|$)/.test(p));
    return STORE.test(hn)&&SITE.test(me)&&/^\/pages\/growbot-preview(\/|$)/.test(p);
  }
  function carry(u){   // the source travels with the visitor: src (when the link has none or an internal one) and Google click ids
    try{
      var o=props(),i,q,s,a=[],drop={},k;u=String(u);
      i=u.indexOf("?");q=query(i<0?"":u.slice(i+1).split("#")[0]);s=String(q.src||"").toLowerCase();
      if(o.src&&(!s||INTERNAL[s]))a.push(["src",o.src]);
      for(k=0;k< CLICK.length;k++)if(o[CLICK[k]]&&!q[CLICK[k]])a.push([CLICK[k],o[CLICK[k]]]);
      for(k=0;k< a.length;k++)drop[a[k][0]]=1;
      return a.length?setParams(u,a,drop):u;
    }catch(e){return u;}
  }
  function onClick(e){
    try{var a=e&&e.target;
      while(a&&String(a.nodeName||"").toUpperCase()!=="A")a=a.parentNode;
      if(!a||!a.href)return;
      var n=isCart(a)?tag(a.href):hop(a)?carry(a.href):a.href;if(n!==a.href)a.href=n;
    }catch(x){}
  }
  function usePostHog(p){
    try{p=p||w.posthog;if(!p||typeof p.register!=="function")return false;
      var o=props(),r={};if(o.src)r.src=o.src;if(o.src_first)r.src_first=o.src_first;
      if(o.src)p.register(r);return true;}catch(e){return false;}
  }
  try{capture();}catch(e){}
  try{if(d.addEventListener){d.addEventListener("click",onClick,true);d.addEventListener("auxclick",onClick,true);}}catch(e){}
  w.GBAttr={tag:tag,props:props,usePostHog:usePostHog,isCart:isCart};
  w.gbAdTag=tag;   // the app's buy buttons build the cart URL in JS and call gbAdTag(u) (name kept from 10-29)
  try{if(w.posthog&&typeof w.posthog.register==="function")usePostHog(w.posthog);}catch(e){}
})(typeof window!=="undefined"?window:null,typeof document!=="undefined"?document:null);
