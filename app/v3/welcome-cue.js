/* 1120: opt-in welcome comparison. One model hint, no scripted spoken line,
   extra model call, permission request, or saved preference. */
(function(root){
  'use strict';
  function missing(state){
    if(!state || state.available===false) return [];
    var out=[];
    if(state.eye===false) out.push({id:'gbkSee',name:'eye',button:'eye button',purpose:'see the world'});
    if(state.ear===false) out.push({id:'gbkMic',name:'ears',button:'headphone/microphone button',purpose:'hear your person'});
    return out;
  }
  function hint(base,state){
    var needs=missing(state); if(!needs.length) return base;
    return base+'\nFor this greeting, make your only invitation a brief request in your own words to tap '+needs.map(function(n){return 'the '+n.button+' so you can '+n.purpose;}).join(' and ')+'. These senses are currently off; do not claim you can already see or hear. Save the other questions for later.';
  }
  function create(env){
    var q=new URLSearchParams(env.location.search),mode=(env.location.pathname==='/'||q.get('welcome')==='bench')?(q.get('welcomeCue')||'voice'):null;
    var firstLook=false,seen=false,timer=null,dialog=null,buttons=[],touched={},until=0,read;
    function clear(){
      if(timer!==null) env.clearTimeout(timer); timer=null;
      buttons.forEach(function(b){b.classList.remove('gb-welcome-cue');b.removeEventListener('pointerdown',touch);}); buttons=[];
    }
    function close(){if(dialog){dialog.close();dialog.remove();dialog=null;}}
    function touch(e){touched[e.currentTarget.id]=true;e.currentTarget.classList.remove('gb-welcome-cue');}
    function styles(){
      if(env.document.getElementById('gbWelcomeCueStyle')) return;
      var s=env.document.createElement('style');s.id='gbWelcomeCueStyle';
      s.textContent='.gb-welcome-cue{outline:2px solid #37e0c8!important;outline-offset:4px;animation:gbWelcomePulse 1.8s ease-in-out infinite!important}@keyframes gbWelcomePulse{50%{box-shadow:0 0 0 7px rgba(55,224,200,.25)}}@media(prefers-reduced-motion:reduce){.gb-welcome-cue{animation:none!important}}#gbWelcomeCueDialog{box-sizing:border-box;width:min(360px,calc(100% - 32px));border:1px solid #37e0c8;border-radius:12px;padding:24px;background:#0b1622;color:#e8f6ff;font:16px/1.5 system-ui}#gbWelcomeCueDialog::backdrop{background:#0009}#gbWelcomeCueDialog h2{font-size:20px;margin-top:0}#gbWelcomeCueDialog button{min-height:44px;padding:10px 14px;border:0;border-radius:6px;margin:8px 8px 0 0;background:#37e0c8;color:#062422;font:inherit}#gbWelcomeCueDialog button:last-child{background:#203244;color:#e8f6ff}';
      env.document.head.appendChild(s);
    }
    function tick(){
      clear();
      if(env.document.hidden||Date.now()>=until) return;
      missing(read()).forEach(function(n){
        var b=env.document.getElementById(n.id);if(!b||touched[n.id])return;
        b.classList.add('gb-welcome-cue');b.addEventListener('pointerdown',touch);buttons.push(b);
      });
      if(buttons.length) timer=env.setTimeout(tick,250);
    }
    function pulse(){styles();until=Date.now()+12000;tick();}
    function popup(state){
      styles();dialog=env.document.createElement('dialog');dialog.id='gbWelcomeCueDialog';dialog.setAttribute('aria-labelledby','gbWelcomeCueTitle');
      var h=env.document.createElement('h2');h.id='gbWelcomeCueTitle';h.textContent=missing(state).length===2?'Let me see and hear':(missing(state)[0].name==='eye'?'Let me see':'Let me hear');dialog.appendChild(h);
      var p=env.document.createElement('p');p.textContent='Use '+missing(state).map(function(n){return 'the '+n.button;}).join(' and ')+' to open my senses. It’s your choice.';dialog.appendChild(p);
      var yes=env.document.createElement('button');yes.type='button';yes.textContent='Show me the buttons';yes.addEventListener('click',function(){close();pulse();var first=missing(read())[0];var b=first&&env.document.getElementById(first.id);if(b)b.focus();});dialog.appendChild(yes);
      var no=env.document.createElement('button');no.type='button';no.textContent='Not now';no.addEventListener('click',close);dialog.appendChild(no);
      dialog.addEventListener('cancel',function(e){e.preventDefault();close();});
      env.document.body.appendChild(dialog);dialog.showModal();
    }
    env.document.addEventListener('visibilitychange',function(){if(env.document.hidden){clear();close();}});
    env.addEventListener('pagehide',function(){clear();close();});
    return {firstView:function(){
      if(!firstLook)return "";firstLook=false;
      return "Your eyes have just opened for the first time together. If a picture reached you and there is no question or task to answer, you may react briefly with one playful comparison grounded in what you actually see. Invent your own wording; otherwise answer their request first.";
    },begin:function(base,getState){
      if(mode!=='voice'&&mode!=='popup')return base;
      read=getState;var state=read();
      if(!seen){seen=true;firstLook=true;if(missing(state).length){if(mode==='voice')pulse();else popup(state);}}
      return mode==='voice'?hint(base,state):base;
    }};
  }
  if(typeof module!=='undefined'&&module.exports)module.exports={missing:missing,hint:hint,create:create};
  else if(root&&root.document&&(root.location.pathname==='/'||new URLSearchParams(root.location.search).get('welcome')==='bench'))root.GBWelcomeCue=create(root);
})(typeof window==='undefined'?null:window);
