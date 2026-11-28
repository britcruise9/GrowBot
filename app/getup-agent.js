/* Shared named/automatic recovery adapter. The immutable Motion Lab engine owns all pose math.
   Automatic admission is a separate internal contract, never a forged human request. */
(function(root){
  'use strict';
  function finite(n){return typeof n==='number'&&isFinite(n);}
  function rawSafe(raw){var c=raw===null?{}:JSON.parse(raw);if(!c||typeof c!=='object'||Array.isArray(c))throw Error('invalid_saved_calibration');
    if(c.SWAP!==undefined&&c.SWAP!==null&&c.SWAP!==false&&c.SWAP!==0)throw Error('swap_not_supported');return raw;}
  function fresh(s,t,sign,gravity){var G=root.GBGetupWire,gr=!!(s&&s.sensorMode==='gravity-only');if(!s||(gr?!(gravity&&G&&typeof G.gravitySample==='function'&&G.gravitySample(s)):![s.t,s.x,s.y,s.z,s.a,s.b,s.g,s.linear].every(finite))||
    (s.sign!==1&&s.sign!==-1)||s.t>t||t-s.t>250)throw Error('sensor_missing_or_stale');if(sign&&s.sign!==sign)throw Error('gravity_sign_changed');return s;}
  /* 1006 SPEED COMPARISON (lab only): a start may ask for k in SPEEDS; anything else is refused before any frame.
     Only the movement stretches (the fold and push, 2000 ms at k=1, take 2000/k through a slowed engine clock); the
     neutral tail, the upright read, its deadline, the hold and the own-motion tail keep their real-time lengths from
     the stretched sweep end. k=1 is 5000/6000/9000/65000/8500 ms and the engine sees the real clock, as before. Gap,
     freshness, posture and the 40 ms tick stay in real time at every k. The page's model path never passes a speed. */
  var SPEEDS=[1,.75,.5];
  function profile(k){var mo=2000/k,se=mo+3000;return {k:k,motionMs:mo,sweepEndMs:se,settleFromMs:se+1000,settleByMs:se+4000,holdEndMs:se+60000,selfMoveMs:se+3500};}
  function Runner(h){this.h=h;this.active=false;this.phase='idle';this.timer=null;this.serial=0;this.spent=-1;this.lastResult='not_run';}
  // Only the explicit host bench opts in. Missing mixed-cache metadata keeps the strict rule.
  Runner.prototype.holdingOkay=function(p){return p.kind==='up'||this.bench===true&&p.soft===true&&finite(p.bad)&&p.bad>=0&&p.bad<4;};
  /* 1113 G2 HOLD TOLERANCE (Brit's bench 11-13, ?getupauto=1): the bench hold quit on ONE read. 09:35:50 hold_posture_moving
     1 s into the hold (and he stood on after the release); 10:46:25 and 10:47:04 hold_posture_unknown, the legs let go
     and he fell back. Each read is the last second of samples, so a short wobble reads bad for about a second after it.
     Now a bench read that is not okay must stay not okay for HOLD_BAD_MS, with no okay read between, before the hold
     lets go (a real fall still ends it about 2 s after it starts). A thin window (fewer than 5 samples or under 200 ms,
     after a timing reset) whose few samples all read upright and still is no evidence either way: it neither counts
     nor clears. Hard evidence (a bad timestamp, sample or sign, a full window that is not soft, missing metadata) and
     every non-bench hold still end at once, as before. */
  var HOLD_BAD_MS=2000;
  /* 1116 STAND TALL (Brit 11-16, the page's stand tall switch, on for everyone since 11-16 21:30 unless ?resttall=0, read through h.stood at start): the tall stance stands
     with the servos limp, so a bench hold has done its job once every read for STOOD_MS reads upright ('up'; each read is
     the last second of samples). A read that is not 'up' (a tolerated wobble included) starts the count again, so the hold
     never lets go on a wobble; HOLD_BAD_MS, the 65 s cap (holdEndMs) and every non-bench hold are unchanged. It ends as the
     cap does (hold_finished), so every downstream path is the same; only ran is shorter. No h.stood (or false): as before.
     1116 STAND TALL fix (Brit's bench 13:02): at 2 s it let go before the page's own ready (3 s of fresh 'up' samples,
     recover_auto_ready upright_3s), so every get-up that stood ended unconfirmed and the third one asked for help while he
     stood. The page's 3 s starts on its first sample after this hold's first 'up' read and ends on a sample, so it trails
     upAt by two sample gaps at most (250 ms each at most: a longer gap empties its window, and that episode cannot count
     anyway; about 35 ms at 60 Hz). 3000 + 2 x 250 = 3500, so ready comes first and the end is a confirmed full hold. */
  var STOOD_MS=3500;
  Runner.prototype.holdKeeps=function(p,now){if(this.holdingOkay(p)){this.holdBadAt=null;return true;}
    if(this.bench!==true||!finite(p.bad)||!finite(p.n)||!finite(p.span)||/^(non_monotonic_time|invalid_sample|sign_changed)$/.test(p.reason))return false;
    var full=p.n>=5&&p.span>=200;if(full&&p.soft!==true)return false;
    if(!full&&p.bad===0)return true;
    if(!finite(this.holdBadAt))this.holdBadAt=now;return now-this.holdBadAt<HOLD_BAD_MS;};
  Runner.prototype.inspect=function(){var h=this.h,G=root.GBGetupWire,t=h.now(),c=h.context(),s=fresh(h.sample(),t,null,!!(h.gravity&&h.gravity()===true));
    if(!G)throw Error('adapter_not_loaded');
    if(!c.enabled||c.paused||c.hidden||c.dreaming||c.asleep)throw Error('not_available');
    if(c.busy)throw Error('body_busy');
    if(!c.transport||!c.ready||c.awake!==1||!c.ws||c.buffer!==0||!finite(c.generation))throw Error('body_unavailable');
    var bench=!!(h.bench&&h.bench()===true);if(bench&&typeof G.TallEngine!=='function')throw Error('adapter_not_loaded');
    return {selection:G.select(h.body(),h.source(),h.mode(),bench,bench&&typeof h.tall==='function'?h.tall():undefined),raw:rawSafe(h.raw()),sample:s,context:c,posture:G.posture(h.samples(),t),bench:bench};};
  Runner.prototype.cancel=function(why){if(!this.active)return;this.active=false;this.serial++;if(this.timer!==null)this.h.clear(this.timer);this.timer=null;
    this.phase='idle';this.lastResult=why||'stopped';this.h.ended(this.lastResult,{everUpright:!!this.confirmed,posture:root.GBGetupWire.posture(this.h.samples(),this.h.now()).kind});};
  Runner.prototype.start=function(request){
    if(this.active)throw Error('already_running');
    var h=this.h,G=root.GBGetupWire,t=h.now(),check=this.inspect(),c=check.context,p=check.posture,self=this;
    var automatic=!!(request&&request.trigger==='automatic'),model=!!(request&&request.trigger==='model');
    if(automatic){if(!finite(request.id)||request.id<=0||!h.automatic||h.automatic(request)!==true)throw Error('automatic_recovery_not_admitted');
      if(this.autoSpent===request.id)throw Error('one_try_per_episode');}
    else if(model){if(!finite(request.id)||request.id<=0||!h.model||h.model(request)!==true)throw Error('model_recovery_not_admitted');if(this.modelSpent===request.id)throw Error('one_try_per_turn');}
    else {if(!request||!request.explicit||!finite(request.id)||!finite(request.age)||request.age<0||request.age>60000)throw Error('current_get_up_request_required');
      if(this.spent===request.id)throw Error('one_try_per_ask');}
    var k=request.speed===undefined?1:request.speed,P;if(SPEEDS.indexOf(k)<0)throw Error('speed_not_offered');P=profile(k);
    if(h.samples().some(function(s){return s.t>=t-1000&&s.y<=-5.5;}))throw Error('inverted_phone_mount');
    // 1113 ALWAYS TRY: only a request that says last:true, and only for a thin window (too few or too short, newest
    // fresh), may start on the host's last good still screen-up read (h.lastGood, at most 10 s old, the thin samples agreeing).
    if(p.kind!=='screen_up'&&!(check.sample.sensorMode!=='gravity-only'&&request.last===true&&p.kind==='unknown'&&/^sample_(count|span)$/.test(p.reason)&&typeof h.lastGood==='function'&&h.lastGood(t)===true))throw Error('start_screen_up_'+p.kind);
    h.acquire();
    // Acquisition cancels prior holds and advances the shared motion generation.
    c=h.context();if(c.busy)throw Error('body_busy');
    this.selection=check.selection;this.raw=check.raw;this.context=c;this.sign=check.sample.sign;this.sensorMode=check.sample.sensorMode||'gyro';
    this.bench=check.bench;this.holdLogAt=-Infinity;this.holdBadAt=null;this.upAt=null;this.stood=!!(h.stood&&h.stood()===true);
    this.engine=new (this.bench?G.TallEngine:G.Engine)(this.selection,t,this.selection.neutral);this.started=t;this.last=t;this.profile=P;
    if(automatic)this.autoSpent=request.id;else if(model)this.modelSpent=request.id;else this.spent=request.id;this.trigger=automatic?'automatic':model?'model':'named';this.requestId=request.id;this.active=true;this.phase='sweep';this.lastResult='running';this.confirmed=false;
    var serial=++this.serial;
    h.owned(this);
    function tick(){if(!self.active||serial!==self.serial)return;
      try{var now=h.now(),n=h.context(),s=fresh(h.sample(),now,self.sign,!!(h.gravity&&h.gravity()===true)),hold=now-t>=P.sweepEndMs,out,post;
        if((s.sensorMode||'gyro')!==self.sensorMode)throw Error('sensor_mode_changed');
        if(!finite(now)||now<self.last||now-self.last>250)throw Error('timer_gap');
        if(!n.enabled||n.paused||n.hidden||n.dreaming||n.asleep||!n.ready||n.awake!==1||n.buffer!==0)throw Error('body_or_page_unavailable');
        if(n.transport!==c.transport||n.ws!==c.ws||n.generation!==c.generation||n.robotId!==c.robotId||n.epoch!==c.epoch||n.owner!==c.owner)throw Error('owner_or_connection_changed');
        if(rawSafe(h.raw())!==self.raw||!G.unchanged(self.selection,h.body(),h.source(),h.mode()))throw Error('calibration_or_body_changed');
        if(self.bench&&!(h.bench&&h.bench()===true))throw Error('not_available');
        self.last=now;
        if(hold&&self.phase==='sweep'){self.phase='settling';h.event('recover_sweep_finished',{elapsedMs:now-t});}
        if(hold&&now-t>=P.settleFromMs){
          post=G.posture(h.samples(),now,t+P.sweepEndMs);
          if(self.phase==='settling'){
            if(post.kind==='up'){self.phase='holding';self.confirmed=true;self.lastResult='upright_observed';h.event('recover_upright_observed',{post:post.kind,n:post.n});}
            else if(now-t>=P.settleByMs)throw Error('upright_not_confirmed_'+post.kind);
          }else if(!self.holdKeeps(post,now))throw Error('hold_posture_'+post.kind);
          else if(post.kind!=='up'&&now-self.holdLogAt>=1000){self.holdLogAt=now;h.event('recover_hold_tolerated',{bad:post.bad,kind:post.kind,bad_ms:self.holdBadAt===null?0:Math.round(now-self.holdBadAt)});}
          if(self.stood&&self.bench&&self.phase==='holding'){if(post.kind!=='up')self.upAt=null;else if(!finite(self.upAt))self.upAt=now;else if(now-self.upAt>=STOOD_MS){h.stop('hold_finished');return;}}
        }
        if(now-t>=P.holdEndMs){h.stop('hold_finished');return;}
        out=self.engine.tick(k===1?now:t+k*(now-t),hold);h.pose(out.sent[0],out.sent[1],c);
        if(!self.sent){self.sent=true;h.event('recover_started',Object.assign({version:G.VERSION,source:self.selection.source,effective:self.selection.cal,neutral:self.selection.neutral,fold:self.selection.fold},self.sensorMode==='gravity-only'?{sensorMode:self.sensorMode}:{}));}
        var due=t+(Math.floor((h.now()-t)/G.TICK_MS)+1)*G.TICK_MS;
        self.timer=h.later(tick,Math.max(0,due-h.now()));
      }catch(e){h.stop(e.message);}
    }
    this.sent=false;tick();return this.active;
  };
  root.GBGetupAgent={Runner:Runner,SPEEDS:SPEEDS.slice(),profile:profile};
})(typeof window!=='undefined'?window:this);
